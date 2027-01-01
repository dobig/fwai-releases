// fwai: whether the user did something in the job sheets after a tap that still waits for its
// computer: the late answer must not take them away from where they are by then.
let acts = 0;

/** A touch in a sheet, or a choice in its menus, which are drawn by the system. */
export const noteAct = () => {
  acts += 1;
};

/** Tells from here on whether there was another. */
export const watchForAct = () => {
  const before = acts;
  return () => acts !== before;
};
