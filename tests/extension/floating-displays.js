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
          const { x, y, width, height } = this.host.getBoundingClientRect();
          return { text:text.textContent, elements:text.childElementCount, box:{ x, y, width, height },
            visible:this.host.matches(':popover-open') };
        }` });
      return { id: node.backendNodeId, ...result.value };
    }));
  } finally { await cdp.detach(); }
}

export async function dragDisplay(page, { x, y, width }, dx, dy) {
  const handleX = x + width / 2, handleY = y + 8;
  await page.mouse.move(handleX, handleY);
  await page.mouse.down();
  await page.mouse.move(handleX + dx, handleY + dy, { steps: 3 });
  await page.mouse.up();
}
