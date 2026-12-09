import { randomBytes } from "node:crypto";

export function elementIdentity(element) {
  const text = value => (value || "").replace(/\s+/g, " ").trim().slice(0, 240);
  const form = element.form ?? element.closest("form");
  return {
    tag: element.localName, type: element.getAttribute("type") || "", name: element.getAttribute("name") || "",
    testId: element.getAttribute("data-testid") || "", text: text(element.textContent),
    label: text(element.getAttribute("aria-label")) || text(Array.from(element.labels || [], label => label.textContent).join(" ")),
    formLabel: form?.getAttribute("aria-label") || "", formName: form?.getAttribute("name") || "",
  };
}

/** Serialized to the observed frame, with the same identity reader used to rebind an anchor. */
function observeElements(root, limit, readIdentity, visible, nodes) {
  const view = root.ownerDocument.defaultView;
  const short = value => (value || "").replace(/\s+/g, " ").trim().slice(0, 100);
  const roles = ["button", "link", "textbox", "combobox", "checkbox", "radio", "switch", "listbox", "option", "tab", "menuitem", "spinbutton", "slider", "searchbox"];
  const controlSelector = 'button, a[href], input:not([type="hidden"]), select, textarea, summary, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"], '
    + roles.map(role => '[role~="' + role + '"]').join(",");
  const noticeSelector = 'h1,h2,h3,[role="heading"],[role="alert"],[role="status"],[role="dialog"],[role="alertdialog"],dialog[open]';
  const observedSelector = controlSelector + "," + noticeSelector;
  const editableSelector = 'input,textarea,select,[contenteditable]:not([contenteditable="false"])';
  const textWithoutValues = node => {
    if (!node || node.closest(editableSelector) || node.isContentEditable) return "";
    if (!node.querySelector(editableSelector)) return node.innerText || "";
    const walker = node.ownerDocument.createTreeWalker(node, 4);
    let value = "", count = 0;
    for (let item; value.length < 200 && count++ < 200 && (item = walker.nextNode());) {
      const parent = item.parentElement;
      if (parent && !parent.closest(editableSelector) && visible(parent)) value += " " + item.nodeValue;
    }
    return value;
  };
  const buttons = { button: "button", a: "link", textarea: "textbox", summary: "button" };
  const inputRoles = { checkbox: "checkbox", radio: "radio", number: "spinbutton", range: "slider", search: "searchbox",
    button: "button", submit: "button", reset: "button", image: "button" };
  const controls = [], notices = [];
  let truncated = false, visited = 0;
  const roots = [root];
  scan: for (const scope of roots) {
    const walker = root.ownerDocument.createTreeWalker(scope, 1);
    for (let node = scope.nodeType === 1 ? scope : walker.nextNode(); node; node = walker.nextNode()) {
      if (++visited > 8000 || (truncated && notices.length === 8)) { truncated = true; break scan; }
      if (node.shadowRoot) roots.push(node.shadowRoot);
      // Once a visible control confirms truncation, only notices can still add to the result.
      const selector = truncated ? noticeSelector : observedSelector;
      if (!node.matches(selector) || !visible(node)) continue;
      if (notices.length < 8 && node.matches(noticeSelector)) {
        const text = short(node.getAttribute("aria-label") || textWithoutValues(node));
        if (text) notices.push({ role: node.getAttribute("role") || (node.localName === "dialog" ? "dialog" : "heading"), text });
      }
      if (truncated || !node.matches(controlSelector)) continue;
      if (controls.length >= limit) { truncated = true; continue; }
      const { tag, type, name, testId, label, formLabel, formName } = readIdentity(node);
      const explicitRole = node.getAttribute("role")?.split(/\s+/).find(role => roles.includes(role));
      const role = explicitRole || buttons[tag] || (tag === "input" ? (inputRoles[node.type] || "textbox")
        : tag === "select" ? (node.multiple || node.size > 1 ? "listbox" : "combobox") : "textbox");
      const editable = node.isContentEditable || ["input", "select", "textarea"].includes(tag);
      const labelledBy = node.getAttribute("aria-labelledby")?.trim().split(/\s+/)
        .map(id => textWithoutValues(node.getRootNode().getElementById?.(id))).filter(Boolean).join(" ");
      const nameText = short(labelledBy || label || (!editable && textWithoutValues(node)) || node.getAttribute("placeholder"));
      const scoped = formLabel && formLabel.length <= 100 ? { within: { role: "form", name: formLabel } } : {};
      const candidates = [];
      if (testId && testId.length <= 100) candidates.push({ ...scoped, testId });
      if (label && label.length <= 100) candidates.push({ ...scoped, label });
      if (nameText && (labelledBy || label || !editable)) candidates.push({ ...scoped, role, name: nameText });
      if (node.id && node.id.length <= 100) candidates.push({ ...scoped, selector: "#" + view.CSS.escape(node.id) });
      if (name && name.length <= 100) candidates.push({ ...scoped, selector: tag + "[name=" + view.CSS.escape(name) + "]" });
      const identity = { tag, type,
        ...(name && name.length <= 100 ? { name } : {}), ...(label && label.length <= 100 ? { label } : {}),
        ...(!editable && !node.querySelector(editableSelector) && node.textContent?.trim() && node.textContent.length <= 100 ? { text: short(node.textContent) } : {}),
        ...(formLabel && formLabel.length <= 100 ? { formLabel } : {}), ...(formName && formName.length <= 100 ? { formName } : {}),
      };
      const disabled = node.matches(":disabled") || !!node.closest('[aria-disabled="true"]');
      const required = node.matches(":required") || node.getAttribute("aria-required") === "true";
      const invalid = node.hasAttribute("aria-invalid") && node.getAttribute("aria-invalid") !== "false";
      nodes?.push(node);
      controls.push({ role, name: nameText, ...(disabled ? { disabled } : {}), ...(required ? { required } : {}),
        ...(invalid ? { invalid } : {}), identity, candidates });
    }
  }
  return { controls, notices, truncated };
}

function visibleElement(node) {
  if (!node.getClientRects().length) return false;
  for (let ancestor = node; ancestor; ancestor = ancestor.getRootNode().host) {
    if (ancestor.closest('[aria-hidden="true"],[inert]')) return false;
  }
  if (node.checkVisibility) return node.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  const style = node.ownerDocument.defaultView.getComputedStyle(node);
  return style.visibility === "visible" && style.opacity !== "0";
}

// Run in the selected frame. DOM access naturally limits this traversal to same-origin children.
function inspect(root, { limit = 80, details = false, summaryOnly = false, wantedText }, observe, identity, visible) {
  const controls = [], notices = [], nodes = [], text = [], dialogs = [];
  const short = value => (value || "").replace(/\s+/g, " ").trim();
  const queue = [{ root, path: "main" }];
  const seenText = new Set();
  const observationDialogText = node => {
    const walker = node.ownerDocument.createTreeWalker(node, 4);
    let text = "", count = 0;
    for (let item; text.length < 160 && count++ < 160 && (item = walker.nextNode());) {
      const parent = item.parentElement;
      if (parent && !parent.isContentEditable && !parent.closest("script,style,noscript,textarea,select") && visible(parent)) text += " " + item.nodeValue;
    }
    return short(text).slice(0, 160);
  };
  let focus = null, truncated = false, visited = 0;
  let focused = details && root.ownerDocument.activeElement;
  while (focused) {
    const inner = focused.shadowRoot?.activeElement || focused.contentDocument?.activeElement;
    if (!inner || inner === focused) break;
    focused = inner;
  }
  for (const scope of queue) {
    const doc = scope.root.ownerDocument;
    const roots = [scope.root];
    if (!wantedText) {
      const observation = observe(scope.root, limit - controls.length, identity, visible, nodes);
      const location = scope.path === "main" ? {} : { frame: scope.path };
      controls.push(...observation.controls.map(({ identity, candidates, ...control }) => ({ ...control, ...location })));
      notices.push(...observation.notices.slice(0, 8 - notices.length).map(notice => ({ ...notice, ...location })));
      truncated ||= observation.truncated;
    }
    let child = 0;
    scan: for (const tree of roots) {
      const walker = doc.createTreeWalker(tree, details || wantedText ? 5 : 1);
      let previousBlock, runningText = "";
      for (let node = tree.nodeType === 1 ? tree : walker.nextNode(); node; node = walker.nextNode()) {
        if (++visited > 20000) {
          truncated = true;
          break scan;
        }
        if (node.nodeType === 1) {
          if (node.shadowRoot) roots.push(node.shadowRoot);
          if ((node.localName === "iframe" || node.localName === "frame") && node.contentDocument?.documentElement && visible(node)) {
            if (queue.length < 32) queue.push({ root: node.contentDocument.documentElement, path: `${scope.path}/${++child}` });
            else truncated = true;
          }
          if (details && dialogs.length < 10 && node.matches('dialog[open],[role="dialog"],[role="alertdialog"]') && visible(node)) {
            const name = short(node.getAttribute("aria-label") || node.getAttribute("aria-labelledby")?.trim().split(/\s+/)
              .map(id => node.getRootNode().getElementById?.(id)?.innerText).filter(Boolean).join(" "));
            dialogs.push(name.slice(0, 160) || observationDialogText(node));
          }
          if (details && node === focused && !["body", "html"].includes(node.localName)) {
            const index = nodes.indexOf(node);
            focus = index >= 0 ? controls[index] : { role: node.getAttribute("role") || node.localName,
              name: short(node.getAttribute("aria-label")).slice(0, 100), ...(scope.path !== "main" ? { frame: scope.path } : {}) };
          }
          continue;
        }
        if (!wantedText && text.length === 80 && truncated) continue;
        const parent = node.parentElement || node.getRootNode().host;
        if (!parent || parent.isContentEditable || parent.closest("script,style,noscript,textarea,select")) continue;
        let value;
        if (!wantedText) {
          value = short(node.nodeValue);
          // Duplicate text adds nothing to the summary, so it does not need a layout check.
          if (!value || seenText.has(value)) continue;
        }
        const range = doc.createRange();
        range.selectNodeContents(node);
        if (!range.getClientRects().length || !visible(parent)) continue;
        if (wantedText) {
          if (short(node.nodeValue).includes(wantedText)) return true;
          // Combine adjacent text in the same block for phrases split across inline elements.
          let block = parent;
          while (block.parentElement && doc.defaultView.getComputedStyle(block).display.startsWith("inline")) block = block.parentElement;
          if (block !== previousBlock) runningText = "";
          runningText = (runningText + node.nodeValue).replace(/\s+/g, " ");
          if (runningText.includes(wantedText)) return true;
          runningText = runningText.slice(-wantedText.length);
          previousBlock = block;
        } else if (text.length < 80) {
          seenText.add(value);
          text.push(value.slice(0, 180));
        } else {
          truncated = true;
        }
      }
    }
    if (visited > 20000) break;
  }
  if (wantedText) return false;
  const summary = { controls, notices, truncated, ...(details ? { url: root.ownerDocument.URL, text, dialogs, focus } : {}) };
  return summaryOnly ? summary : { summary, nodes, documents: nodes.map(node => node.ownerDocument) };
}

const inspectors = `${observeElements}, ${elementIdentity}, ${visibleElement}`;
export const readObservation = new Function("root", "limit", `return (${observeElements})(root, limit, ${elementIdentity}, ${visibleElement})`);
export const readCompactObservation = new Function("root", "options", `return (${inspect})(root, options, ${inspectors})`);
export const waitForVisibleText = new Function("wantedText", `return !!document.documentElement && (${inspect})(document.documentElement, { wantedText }, ${inspectors})`);

export function staleRef(ref) {
  return Object.assign(new Error(`Stale ref ${ref}. Take a fresh snapshot.`), { code: "stale_ref" });
}

let nextRef = randomBytes(6).readUIntBE(0, 6);

export class PageRefs {
  constructor(page, allocate = count => { const first = nextRef + 1; nextRef += count; return first; }) {
    this.page = page;
    this.allocate = allocate;
    this.refs = new Map();
    this.generation = 0;
    this.invalidate = () => {
      this.generation++;
      this.refs.clear();
      const capture = this.capture;
      this.capture = undefined;
      if (capture) void capture.dispose().catch(() => {});
    };
    for (const event of ["framenavigated", "framedetached", "close", "crash"]) page.on(event, this.invalidate);
  }

  reset() {
    this.observation = undefined;
    this.invalidate();
  }

  async observe(frame, locator, options, timeout) {
    const observation = this.observation = Symbol();
    this.invalidate();
    const deadline = Date.now() + timeout;
    do {
      const generation = this.generation;
      let capture;
      try {
        capture = await locator.evaluateHandle(readCompactObservation, options, { timeout: Math.max(1, deadline - Date.now()) });
        const summary = await capture.evaluate(result => result.summary);
        if (observation !== this.observation || this.page.isClosed()) break;
        if (generation !== this.generation) continue;
        const first = this.allocate(summary.controls.length);
        const controls = summary.controls.map((control, index) => {
          const ref = `@e${first + index}`;
          this.refs.set(ref, index);
          return { ref, ...control };
        });
        this.capture = capture;
        this.frame = frame;
        return { ...summary, controls };
      } catch (error) {
        if (generation === this.generation) throw error;
      } finally {
        if (capture && capture !== this.capture) await capture.dispose().catch(() => {});
      }
    } while (observation === this.observation && !frame.isDetached() && !this.page.isClosed() && Date.now() < deadline);
    throw staleRef("(page changed during snapshot)");
  }

  async resolve(ref) {
    const capture = this.capture, index = this.refs.get(ref), snapshotFrame = this.frame;
    const current = () => this.capture === capture && !this.page.isClosed();
    if (!capture || index === undefined) throw staleRef(ref);
    let handle, adopted;
    try {
      handle = await capture.evaluateHandle((result, index) => {
        const node = result.nodes[index];
        const document = result.documents[index];
        return node?.isConnected && node.ownerDocument === document && document.defaultView?.document === document ? node : undefined;
      }, index);
      const element = handle.asElement();
      if (!element || !current()) throw staleRef(ref);
      const frame = await element.ownerFrame();
      if (!frame || frame.isDetached() || !current()) throw staleRef(ref);
      if (frame !== snapshotFrame) adopted = await frame.evaluateHandle(node => node, element);
      if (!current()) throw staleRef(ref);
      return { page: this.page, frame, snapshotFrame, element: adopted?.asElement() ?? element, current,
        dispose: async () => { await Promise.allSettled([handle.dispose(), adopted?.dispose()]); } };
    } catch {
      await Promise.allSettled([handle?.dispose(), adopted?.dispose()]);
      throw staleRef(ref);
    }
  }

  dispose() {
    for (const event of ["framenavigated", "framedetached", "close", "crash"]) this.page.off(event, this.invalidate);
    this.reset();
  }
}
