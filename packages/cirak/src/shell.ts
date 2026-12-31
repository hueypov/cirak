/**
 * The commands a shell line runs, for the builder guard (./guard.ts). Quotes, comments and here-documents are read as
 * the shell reads them, so text that only names a command (a search, a commit message, a file written with `cat <<EOF`)
 * is a word or an input, never a command. Pure. No full shell: variables and globs stay as written.
 */

/** One command: its words with their quotes taken off, and the here-documents it reads. */
export type Ran = { readonly words: ReadonlyArray<string>; readonly input: ReadonlyArray<string> };

/** Every command `line` runs, those inside `(…)`, `$(…)` and backticks too. */
export const ranBy = (line: string): ReadonlyArray<Ran> => {
  type Open = { words: Array<string>; input: Array<string> };
  const all: Array<Open> = [];
  /** Here-documents named on this line. Their text starts on the next one. */
  let awaited: Array<{ readonly end: string; readonly tabs: boolean; readonly of: Open }> = [];
  let i = 0;

  /** From just after a line's end: gives each awaited here-document its text. One with no end is left as commands. */
  const readDocuments = () => {
    for (const { end, tabs, of } of awaited) {
      const lines = line.slice(i).split("\n");
      const last = lines.findIndex((l) => (tabs ? l.replace(/^\t+/, "") : l) === end);
      if (last === -1) continue;
      of.input.push(lines.slice(0, last).join("\n"));
      i = Math.min(line.length, i + lines.slice(0, last + 1).join("\n").length + 1);
    }
    awaited = [];
  };

  /** The text of a `"…"`, from just after its first quote. What it runs is read as commands. */
  const quoted = (): string => {
    let text = "";
    while (i < line.length && line[i] !== '"') {
      if (line[i] === "\\") {
        const next = line[i + 1] ?? "";
        text += next === "\n" ? "" : '"$`\\'.includes(next) ? next : `\\${next}`;
        i += 2;
      } else if (line.startsWith("$(", i)) {
        i += 2;
        read(")");
      } else if (line[i] === "`") {
        i += 1;
        read("`");
      } else text += line[i++];
    }
    i += 1;
    return text;
  };

  /** Reads commands up to `until`, or to the end of the line's text. */
  const read = (until: ")" | "`" | null): void => {
    let command: Open = { words: [], input: [] };
    let word: string | null = null;
    all.push(command);
    const endWord = () => {
      if (word !== null) command.words.push(word);
      word = null;
    };
    const endCommand = () => {
      endWord();
      command = { words: [], input: [] };
      all.push(command);
    };
    while (i < line.length) {
      const c = line[i]!;
      if (c === until) {
        i += 1;
        break;
      }
      const doc: RegExpExecArray | null = word === null || /^\d+$/.test(word) ? /^<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([^\s'"<>;&|()]+))/.exec(line.slice(i)) : null;
      if (doc !== null) {
        awaited.push({ end: (doc[2] ?? doc[3] ?? doc[4])!, tabs: doc[1] === "-", of: command });
        i += doc[0].length;
      } else if (c === "\\") {
        if (line[i + 1] !== "\n") word = (word ?? "") + (line[i + 1] ?? "");
        i += 2;
      } else if (c === "'") {
        const end = line.indexOf("'", i + 1);
        word = (word ?? "") + line.slice(i + 1, end === -1 ? line.length : end);
        i = end === -1 ? line.length : end + 1;
      } else if (c === '"') {
        i += 1;
        word = (word ?? "") + quoted();
      } else if (line.startsWith("$(", i) || c === "`") {
        i += c === "`" ? 1 : 2;
        word ??= "";
        read(c === "`" ? "`" : ")");
      } else if (c === "(") {
        i += 1;
        endCommand();
        read(")");
      } else if (c === "#" && word === null) {
        const end = line.indexOf("\n", i);
        i = end === -1 ? line.length : end;
      } else if (c === "\n") {
        i += 1;
        endCommand();
        readDocuments();
      } else if (";&|)".includes(c)) {
        i += 1;
        endCommand();
      } else if (/\s/.test(c)) {
        i += 1;
        endWord();
      } else {
        word = (word ?? "") + c;
        i += 1;
      }
    }
    endWord();
  };

  read(null);
  return all.filter(({ words }) => words.length > 0);
};
