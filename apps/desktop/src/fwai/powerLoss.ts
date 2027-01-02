// Power lost during a save can leave a file of NULs, or an empty one: it holds nothing to keep.
export const isBlankAfterPowerLoss = (raw: string): boolean =>
  raw.replaceAll("\0", "").trim() === "";
