import { installServerModuleHooks } from "./serverModuleHooks.ts";

installServerModuleHooks(process.env, __filename);
