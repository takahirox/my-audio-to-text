// Single-graph regressions inspect the most recently started execution.
export async function latestView(page) {
  const view = await page.evaluate(() => window.desktop.get());
  return { session: { phase: 'idle', error: '' }, items: [], ...view, ...view.executions.at(-1) };
}
