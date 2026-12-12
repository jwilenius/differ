// The `.code` cells of both jw-differ views: positions in their text, and new
// markup for cells already on the page. Plain top-level functions, loaded
// before the view's own script.

/** How many characters of a cell come before a DOM position inside it. */
function textOffset(cell, node, offset) {
  const range = document.createRange();
  range.selectNodeContents(cell);
  range.setEnd(node, offset);
  return range.toString().length;
}

/** The DOM position `offset` characters into a cell; its end when the cell is shorter. */
function textPosition(cell, offset) {
  const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
  let remaining = Math.max(0, offset);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (remaining <= node.textContent.length) {
      return { node, offset: remaining };
    }
    remaining -= node.textContent.length;
  }
  return { node: cell, offset: cell.childNodes.length };
}

/**
 * Colours the panes of a `RecolorUpdate` message in place. Only the markup inside the lines changes, so the page keeps
 * its scroll position.
 */
function recolorPanes(panes) {
  const replacements = panes.flatMap(({ pane, styles, lines }) => {
    document.getElementById(`${pane}-styles`).textContent = styles;
    const cells = document.getElementById(`scroll-${pane}`).querySelectorAll(".code");
    return lines.map(({ line, html }) => ({ cell: cells[line], html }));
  });
  replaceMarkup(replacements);
}

/** Gives each `{ cell, html }` its new markup, which holds the same text, keeping the caret or selection where it was in the text. */
function replaceMarkup(replacements) {
  const selection = window.getSelection();
  const ends = selection && selection.rangeCount > 0
    ? [cellPosition(selection.anchorNode, selection.anchorOffset), cellPosition(selection.focusNode, selection.focusOffset)]
    : [];
  for (const { cell, html } of replacements) {
    cell.innerHTML = html;
  }
  const isSelectionLost = ends.some((end) => end.cell !== null && replacements.some(({ cell }) => cell === end.cell));
  if (isSelectionLost) {
    const [anchor, focus] = ends.map((end) => (end.cell === null ? end : textPosition(end.cell, end.offset)));
    selection.setBaseAndExtent(anchor.node, anchor.offset, focus.node, focus.offset);
  }
}

/** A DOM position as the cell it is in and the characters before it there; as it is, with a null `cell`, outside any cell. */
function cellPosition(node, offset) {
  const element = node instanceof Element ? node : node.parentElement;
  const cell = element ? element.closest(".code") : null;
  return cell === null ? { cell, node, offset } : { cell, offset: textOffset(cell, node, offset) };
}
