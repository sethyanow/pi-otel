import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** The config file of the extension. */
export interface ConfigFile {
  readonly path: string;
  /** The text of the file. It is undefined when there is no file, or when the file cannot be read. */
  readonly read: () => string | undefined;
  /** Replaces the text of the file. It makes the file and its folder when they are not there. */
  readonly write: (text: string) => void;
}

/** The config file in pi's agent folder. */
export function configFileIn(agentFolder: string): ConfigFile {
  const path = join(agentFolder, "configs", "otel.json");

  return {
    path,
    read: () => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        // pi must load the extension also when the file is not there or cannot be read.
        return undefined;
      }
    },
    write: (text) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    },
  };
}
