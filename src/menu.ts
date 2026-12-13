import { DynamicBorder, type ExtensionCommandContext, getSettingsListTheme, keyHint, type Theme } from "@earendil-works/pi-coding-agent";
import { Box, Container, type Focusable, Input, type SettingItem, SettingsList, Spacer, Text } from "@earendil-works/pi-tui";

import {
  type CommandOutcome,
  DEFAULT_ENDPOINT,
  NO_CAP,
  type SettingView,
  type SettingsState,
  settingViews,
  settingsNotes,
} from "./command.ts";

type ApplyCommand = (args: string) => CommandOutcome;

interface TypedValue {
  readonly hint: string;
  readonly removal: string;
  readonly fileValue: (state: SettingsState) => string;
}

interface MenuSetting {
  readonly label: string;
  readonly description: string;
  readonly typedValue: TypedValue | undefined;
}

const MENU_SETTINGS: Record<SettingView["name"], MenuSetting> = {
  content: {
    label: "Content capture",
    description: "Records the text of the prompts, the answers, the system prompt and the tools.",
    typedValue: undefined,
  },
  endpoint: {
    label: "Collector endpoint",
    description: "The address of the OpenTelemetry collector. A new address applies when the open prompt ends.",
    typedValue: {
      hint: `An http or https address. ${DEFAULT_ENDPOINT} removes the address from the file.`,
      removal: DEFAULT_ENDPOINT,
      fileValue: (state) => state.file.endpoint ?? "",
    },
  },
  cap: {
    label: "Content cap",
    description: "The largest size of one content value, in UTF-8 bytes. A longer value is cut.",
    typedValue: {
      hint: `A positive whole number of bytes. ${NO_CAP} removes the cap from the file.`,
      removal: NO_CAP,
      fileValue: (state) => state.file.contentMaxBytes?.toString() ?? "",
    },
  },
};

function shownSetting(view: SettingView): Pick<SettingItem, "currentValue" | "description"> {
  const variables = view.overrides.map(({ variable }) => variable);

  return {
    // The names come first: the settings list cuts a long value at the width of the terminal.
    currentValue: variables.length === 0 ? view.value : `set by ${variables.join(", ")}: ${view.value}`,
    description: [MENU_SETTINGS[view.name].description, ...view.overrides.map(({ note }) => note)].join(" "),
  };
}

interface ValueEntryOptions {
  readonly title: string;
  readonly typedValue: TypedValue;
  readonly value: string;
  /** Runs the change, and gives the text for the user when the change did not happen. */
  readonly submit: (value: string) => string | undefined;
  readonly close: () => void;
}

class ValueEntry extends Container implements Focusable {
  private readonly input: Input;
  private readonly refusal = new Text("", 2, 0);

  constructor(theme: Theme, { title, typedValue, value, submit, close }: ValueEntryOptions) {
    super();
    this.input = new Input({ placeholder: typedValue.removal, placeholderStyle: (text) => theme.fg("dim", text) });
    this.input.setValue(value);
    this.input.onSubmit = (typed) => {
      const reason = submit(typed.trim() === "" ? typedValue.removal : typed);

      if (reason === undefined) close();
      else this.refusal.setText(theme.fg("error", reason));
    };

    this.input.onEscape = close;

    const inputLine = new Box(2, 0);

    inputLine.addChild(this.input);
    this.addChild(new Text(theme.bold(theme.fg("accent", title)), 2, 0));
    this.addChild(new Text(theme.fg("muted", typedValue.hint), 2, 0));
    this.addChild(new Spacer(1));
    this.addChild(inputLine);
    this.addChild(this.refusal);
    this.addChild(new Spacer(1));
    this.addChild(new Text(`${keyHint("tui.input.submit", "save")}  ${keyHint("tui.select.cancel", "go back")}`, 2, 0));
  }

  get focused(): boolean {
    return this.input.focused;
  }

  set focused(focused: boolean) {
    this.input.focused = focused;
  }

  handleInput(data: string): void {
    this.input.handleInput(data);
  }
}

export async function showSettingsMenu(ctx: ExtensionCommandContext, shown: SettingsState, applyCommand: ApplyCommand): Promise<void> {
  let state = shown;

  await ctx.ui.custom<void>((tui, theme: Theme, _keybindings, done) => {
    let focused = false;
    let entry: ValueEntry | undefined;
    const notes = new Text("", 2, 0);
    const items = new Map<string, SettingItem>();

    const refresh = (): void => {
      notes.setText(
        settingsNotes(state)
          .map((note) => theme.fg("warning", note))
          .join("\n"),
      );

      for (const view of settingViews(state)) Object.assign(items.get(view.name) ?? {}, shownSetting(view));
    };

    const change = (args: string): string | undefined => {
      const outcome = applyCommand(args);

      if (outcome.kind === "settings") state = outcome.state;

      // A failed change also needs this: the list showed its own next value before the change ran.
      refresh();

      switch (outcome.kind) {
        case "refusal":
          return outcome.reason;
        case "failure":
          return outcome.message;
        case "settings":
          return undefined;
      }
    };

    const toggle = (id: string): void => {
      const problem = change(id);

      if (problem !== undefined) ctx.ui.notify(problem, "error");
    };

    const openEntry = (name: SettingView["name"], typedValue: TypedValue, close: () => void): ValueEntry => {
      const closeEntry = (): void => {
        entry = undefined;
        close();
      };

      entry = new ValueEntry(theme, {
        title: MENU_SETTINGS[name].label,
        typedValue,
        value: typedValue.fileValue(state),
        submit: (typed) => change(`${name} ${typed}`),
        close: closeEntry,
      });
      entry.focused = focused;

      return entry;
    };

    for (const view of settingViews(state)) {
      const { label, typedValue } = MENU_SETTINGS[view.name];

      items.set(view.name, {
        id: view.name,
        label,
        ...shownSetting(view),
        ...(typedValue === undefined
          ? { values: ["on", "off"] }
          : { submenu: (_value: string, close: () => void) => openEntry(view.name, typedValue, close) }),
      });
    }

    const list = new SettingsList([...items.values()], items.size, getSettingsListTheme(), toggle, done);
    const menu = new Container();

    refresh();
    menu.addChild(new DynamicBorder((text) => theme.fg("border", text)));
    // The padding puts the text in line with the labels of the list, which start after its cursor.
    menu.addChild(new Text(theme.bold(theme.fg("accent", "pi-otel settings")), 2, 0));
    menu.addChild(new Text(theme.fg("dim", `File: ${state.path}`), 2, 0));
    menu.addChild(notes);
    menu.addChild(new Spacer(1));
    menu.addChild(list);
    menu.addChild(new DynamicBorder((text) => theme.fg("border", text)));

    return {
      capturesViewportInput: list.capturesViewportInput,
      // The entry has a text cursor, and pi places the cursor of the terminal only in a component that has the focus.
      get focused() {
        return focused;
      },
      set focused(value: boolean) {
        focused = value;

        if (entry) entry.focused = value;
      },
      render: (width) => menu.render(width),
      invalidate: () => menu.invalidate(),
      handleMouse: (event) => menu.handleMouse(event),
      handleInput: (data) => {
        list.handleInput(data);
        tui.requestRender();
      },
    };
  });
}
