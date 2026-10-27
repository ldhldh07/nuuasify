/** Keep the trigger and start of expanded content visible within its scroll viewport. */
export function disclosureScrollDelta({ viewportTop, viewportBottom, triggerTop, panelBottom, loading = false, margin = 16 }) {
  const roomAbove = Math.max(0, triggerTop - viewportTop - margin);
  const overflowBelow = Math.max(0, panelBottom - viewportBottom + margin);
  return loading && overflowBelow > 0 ? roomAbove : Math.min(roomAbove, overflowBelow);
}
