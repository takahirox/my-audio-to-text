// The display text lives in a closed shadow root in both hosts.
export async function floatingDisplays(context, page) {
  const cdp = await context.newCDPSession(page);
  try {
    const { root } = await cdp.send('DOM.getDocument');
    const { nodeIds } = await cdp.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: '[data-local-floating-display]' });
    return await Promise.all(nodeIds.map(async nodeId => {
      const { node } = await cdp.send('DOM.describeNode', { nodeId, depth: 1, pierce: true });
      const { object } = await cdp.send('DOM.resolveNode', { backendNodeId: node.shadowRoots[0].backendNodeId });
      const { result } = await cdp.send('Runtime.callFunctionOn', { objectId: object.objectId, returnByValue: true,
        functionDeclaration: `function() {
          const text = this.querySelector('p');
          const style = getComputedStyle(text);
          const { x, y, width, height } = this.host.getBoundingClientRect();
          return { text:text.textContent, elements:text.childElementCount, box:{ x, y, width, height },
            textHeight:text.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom),
            scrollTop:text.scrollTop,
            scrollable:text.scrollHeight > text.clientHeight, visible:width > 0 && height > 0 };
        }` });
      return { id: node.backendNodeId, ...result.value };
    }));
  } finally { await cdp.detach(); }
}

export async function dragDisplay(page, { x, y, width, height }, dx, dy, grip = 'move') {
  const handleX = x + (grip === 'start' ? 6 : grip === 'end' ? width - 6 : width / 2);
  const handleY = y + (grip === 'end' ? height - 6 : 6);
  await page.mouse.move(handleX, handleY);
  await page.mouse.down();
  await page.mouse.move(handleX + dx, handleY + dy, { steps: 3 });
  await page.mouse.up();
}
