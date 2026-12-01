/**
 * fwai: every name fwai shows or registers instead of upstream T3 Code's. Upstream files keep
 * upstream's strings; the build rewrites their copy with `fwaiBrandCopy` (see
 * docs/fwai/upstream.md, Branding), and code that needs a value at runtime imports it from here.
 */
import { FWAI_MCP_SERVER_NAME } from "./fwaiMcpNames.ts";
import { fwaiDesktopIdentity } from "./fwaiDesktopIdentity.ts";

const PROD_DESKTOP = fwaiDesktopIdentity("prod");

export const BRAND = {
  productName: "fwai",
  connectName: "fwai Connect",
  accountName: "fwai Account",
  cliName: PROD_DESKTOP.commandName,
  /** Directory under the home directory, and a worktree's dev state directory. */
  dataDirName: PROD_DESKTOP.homeDirName,
  /** Electron profile directories under the OS app-data directory. */
  electronProfileName: PROD_DESKTOP.userDataDirName,
  electronDevProfileName: `${PROD_DESKTOP.userDataDirName}-dev`,
  mcpServerName: FWAI_MCP_SERVER_NAME,
  mcpToolPrefix: "fwai_code_",
  /** Upstream variable names are kept; variables fwai adds use the second prefix. */
  envPrefix: "T3CODE_",
  fwaiEnvPrefix: "T3CODE_FWAI_",
  /** Kept under upstream's name: the data directory override. */
  homeEnvVar: "T3CODE_HOME",
  urlSchemes: { prod: PROD_DESKTOP.scheme, dev: "fwai-dev", preview: "fwai-preview" },
  bundleIds: {
    prod: PROD_DESKTOP.appId,
    dev: "com.fwaii.code.dev",
    preview: "com.fwaii.code.preview",
  },
  linuxDesktopEntryName: PROD_DESKTOP.linuxDesktopEntryName,
  temporaryBranchPrefix: "fwai/",
  releaseRepository: "dobig/fwai-releases",
} as const;
