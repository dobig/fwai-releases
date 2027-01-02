// fwai: how much of the room above a thread's composer its status lines take. The cards under them
// get what is left, or they would push the lines up behind the header.
import { makeMutable } from "react-native-reanimated";

export const statusBarsHeight = makeMutable(0);
