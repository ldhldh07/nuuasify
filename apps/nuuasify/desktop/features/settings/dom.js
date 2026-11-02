/** Sync this form in place so state updates keep native focus, selection and textarea sizing. */
export function updateSettingsDom(root, markup) {
  const template = root.ownerDocument.createElement("template");
  template.innerHTML = markup;
  updateChildren(root, template.content);
}

function updateChildren(parent, nextParent) {
  const nextChildren = [...nextParent.childNodes];
  for (const [index, next] of nextChildren.entries()) {
    let current = parent.childNodes[index];
    if (next.id && current?.id !== next.id) {
      const existing = [...parent.childNodes].find(node => node.id === next.id);
      if (existing) { parent.insertBefore(existing, current ?? null); current = existing; }
    }
    if (!current) { parent.appendChild(next.cloneNode(true)); continue; }
    if (current.nodeType !== next.nodeType || current.nodeName !== next.nodeName || current.id !== next.id) {
      current.replaceWith(next.cloneNode(true));
      continue;
    }
    if (next.nodeType === 3) {
      if (current.nodeValue !== next.nodeValue) current.nodeValue = next.nodeValue;
      continue;
    }
    if (next.nodeType !== 1) continue;
    for (const attribute of [...current.attributes]) {
      // Native textarea resize is local presentation, not an editable rule value.
      if (next.nodeName === "TEXTAREA" && attribute.name === "style" && !next.hasAttribute("style")) continue;
      if (!next.hasAttribute(attribute.name)) current.removeAttribute(attribute.name);
    }
    for (const attribute of next.attributes) {
      if (current.getAttribute(attribute.name) !== attribute.value) current.setAttribute(attribute.name, attribute.value);
    }
    if (next.nodeName === "INPUT" || next.nodeName === "TEXTAREA") {
      if (current.value !== next.value) current.value = next.value;
      if (next.nodeName === "INPUT") current.checked = next.checked;
    } else {
      updateChildren(current, next);
      if (next.nodeName === "SELECT" && current.value !== next.value) current.value = next.value;
    }
  }
  while (parent.childNodes.length > nextChildren.length) parent.lastChild.remove();
}
