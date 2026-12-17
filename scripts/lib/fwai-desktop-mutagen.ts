/** fwai: Mutagen for cloud file sync; built by scripts/fwai-desktop-mutagen.sh for every stage. */
export const fwaiDesktopMutagenResources = (env: NodeJS.ProcessEnv = process.env) => {
  const dir = env.T3CODE_FWAI_MUTAGEN_DIR;
  return dir ? [{ from: dir, to: "mutagen" }] : [];
};
