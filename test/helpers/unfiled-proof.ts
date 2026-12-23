/**
 * The proof a fixture task names when no suite in this repository should hold it, as with a task that isn't built yet.
 *
 * An approve checks each filed proof against the real checkout: it runs every test file that contains the title, at head
 * and at main. A title written out in a suite therefore makes the approve load that suite. The two halves are joined here
 * so that no file holds the whole title.
 */
export const UNFILED_PROOF_TITLE = ["a fixture approval's task", "has no test of its own yet"].join(" ");
