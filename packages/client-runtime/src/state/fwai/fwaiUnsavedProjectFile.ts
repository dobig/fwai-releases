/** What an unsaved draft knows about the file on disk, so its save cannot replace somebody else's change. */
export interface FwaiUnsavedProjectFileFields {
  /**
   * Revisions of the texts a save may replace: what the person saw before the edit, and what a
   * save that got no answer may have left. Null is the person's decision to replace anything.
   * Absent, the save replaces what is there.
   */
  readonly replaces?: ReadonlyArray<string> | null;
  /** The file has another text on disk, so only a save that the person decided on goes out. */
  readonly changedOnDisk?: boolean;
}
