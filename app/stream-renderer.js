const structuralTags = new Set(['P', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'LI', 'BLOCKQUOTE',
    'DIV', 'SPAN', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'PRE', 'CODE', 'STRONG', 'EM', 'DEL', 'A', 'BUTTON']);
const entranceTags = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'BLOCKQUOTE', 'TR', 'PRE']);
const entranceBlocks = '.assistant-md-table-wrap, .assistant-md-code-container, .math-display-block, .math-inline, .citation-badge, .citation-source-logo';
/** @param {string} name */
const presentationAttribute = name => name === 'data-response-enter' || name.startsWith('data-ui-bind-');

/** @param {Element} existing @param {Element} incoming */
function matchingShape(existing, incoming) {
    if (existing.nodeName !== incoming.nodeName || !structuralTags.has(existing.nodeName)) return false;
    /** @param {Element} node */
    const attributes = node => Array.from(node.attributes).filter(attribute => !presentationAttribute(attribute.name));
    const current = attributes(existing), next = attributes(incoming);
    return current.length === next.length && next.every(attribute => existing.getAttribute(attribute.name) === attribute.value);
}

/** @param {Node} node @param {boolean} motion */
function enter(node, motion) {
    if (!motion || !(node instanceof Element)) return;
    if (node.nodeName === 'UL' || node.nodeName === 'OL') {
        for (const item of node.children) enter(item, motion);
        return;
    }
    if (!entranceTags.has(node.nodeName) && !node.matches(entranceBlocks)) return;
    node.setAttribute('data-response-enter', '');
    /** @param {Event} event */
    const finish = event => {
        if (event.target !== node || !('animationName' in event) || event.animationName !== 'response-enter') return;
        node.removeAttribute('data-response-enter');
        node.removeEventListener('animationend', finish);
        node.removeEventListener('animationcancel', finish);
    };
    node.addEventListener('animationend', finish);
    node.addEventListener('animationcancel', finish);
}

/** @param {Element} parent @param {ChildNode[]} incoming @param {number} start @param {boolean} motion */
function reconcile(parent, incoming, start, motion) {
    let index = start;
    for (const next of incoming) {
        const current = parent.childNodes[index++];
        if (!current || current.isEqualNode(next)) {
            if (!current) { enter(next, motion); parent.append(next); }
            continue;
        }
        if (current.nodeType === 3 && next.nodeType === 3) current.nodeValue = next.nodeValue;
        else if (current instanceof Element && next instanceof Element && matchingShape(current, next)) reconcile(current, Array.from(next.childNodes), 0, motion);
        else { enter(next, motion); current.replaceWith(next); }
    }
    while (parent.childNodes.length > index && parent.lastChild) parent.lastChild.remove();
}

// The caller supplies sanitized markup. Completed blocks before the active
// boundary are untouched even when their controls have changed locally.
/** @param {HTMLElement} element @param {string} stable @param {string} active */
export function updateResponseBlocks(element, stable, active, start = 0, motion = false) {
    const template = element.ownerDocument.createElement('template');
    /** @param {string} html */
    const parse = html => {
        if (!html) return [];
        template.innerHTML = html;
        return Array.from(template.content.childNodes).filter(node => node.nodeType !== 3 || node.textContent?.trim());
    };
    const prefix = parse(stable);
    reconcile(element, [...prefix, ...parse(active)], start, motion);
    return start + prefix.length;
}
