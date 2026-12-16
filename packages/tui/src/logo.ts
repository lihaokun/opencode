export const logo = {
  left: ["    ", "█▀▀▀", "█^^ ", "▀   "],
  right: ["             ▄     ", "█▀▀▀ █▀▀█ █▀▀█ █▀▀█", "█___ █__█ █__█ █^^^", "▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀"],
}

export const glyphs = logo

export function plainLogo(): string[] {
  return logo.left.map((row, index) => `${row} ${logo.right[index]}`.replace(/[_~,]/g, " ").replace(/\^/g, "▀"))
}

export const go = {
  left: ["    ", "█▀▀▀", "█_^█", "▀▀▀▀"],
  right: ["    ", "█▀▀█", "█__█", "▀▀▀▀"],
}

export const marks = "_^~,"
