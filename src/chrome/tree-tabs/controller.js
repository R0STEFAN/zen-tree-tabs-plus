/* Wires everything together: listens to Zen's tab events, turns them into
 * tree edits, and re-renders. Event handlers and user actions are the only
 * code that changes links; rendering just reflects them.
 *
 * The instance is window.gZenTreeTabs (see tree-tabs.uc.js). */
"use strict";

const TAB_EVENTS = [
  "TabOpen",
  "TabClose",
  "TabMove",
  "TabSelect",
  "TabPinned",
  "TabGrouped",
  "TabUngrouped",
  "ZenSplitViewTabsSplit",
  "ZenTabRemovedFromSplit",
  "TabGroupRemoved",
  "SSTabRestoring",
  "ZenURLBarClosed",
];

class ZenTreeTabs {
  tree = new Tree();
  renderer = new Renderer(this.tree);
  store = new Store(() => this.scheduleFlush(), () => this.sync.notifyLocalChange());
  sync = new TreeSync();
  dnd = new DragAndDrop(this.tree, () => this.scheduleFlush());

  #flushQueued = false;
  #pendingOpens = new Set();
  #pendingMoves = new Set();
  #pendingGrouped = new Set();
  #pendingChildPrompt = null;
  #closingSubtree = false;
  #collapseAnimations = new WeakMap();
  #cleanups = [];
  #stopped = false;

  // ------------------------------------------------------------ lifecycle

  init() {
    document.documentElement.style.setProperty("--ztt-indent-step", `${INDENT_PX}px`);
    for (const type of TAB_EVENTS) {
      window.addEventListener(type, this);
    }
    window.addEventListener("mousedown", this, true);
    window.addEventListener("click", this, true);
    this.#cleanups.push(
      () => {
        for (const type of TAB_EVENTS) {
          window.removeEventListener(type, this);
        }
        window.removeEventListener("mousedown", this, true);
        window.removeEventListener("click", this, true);
      },
      this.dnd.attach(),
      this.sync.attach(),
      createTreeMenu(this),
      createShortcuts(this)
    );

    for (const tab of gBrowser.tabs) {
      this.store.restore(tab);
    }
    // Windows that mirror ours (Zen window sync) hold the freshest state.
    for (const tab of gBrowser.tabs) {
      this.store.pull(tab);
    }
    this.rebuild();
  }

  uninit() {
    this.#stopped = true; // a flush still queued must not redecorate afterwards
    this.#pendingChildPrompt = null;
    for (const el of this.tree.allNodes()) {
      this.#collapseAnimations.get(el)?.cancel();
    }
    for (const cleanup of this.#cleanups.reverse()) {
      try {
        cleanup();
      } catch (e) {
        console.error(e);
      }
    }
    this.#cleanups = [];
    // Leave ztt-parent/ztt-collapsed alone: they are harmless without the
    // stylesheet and let a re-enabled mod pick the tree back up.
    this.renderer.clear();
    document.documentElement.style.removeProperty("--ztt-indent-step");
  }

  // --------------------------------------------------------------- events

  handleEvent(event) {
    const target = event.target;
    switch (event.type) {
      case "TabOpen":
        if (!this.sync.isApplying) {
          this.#pendingOpens.add(target);
        }
        this.scheduleFlush();
        break;
      case "TabClose":
        this.#onTabClose(target);
        break;
      case "TabMove":
      case "TabUngrouped":
      case "ZenSplitViewTabsSplit":
      case "ZenTabRemovedFromSplit":
        if (!this.tree.internalMoves && !this.#isMirroredChange() && !this.sync.isApplying) {
          this.#pendingMoves.add(target);
        }
        this.scheduleFlush();
        break;
      case "TabGrouped":
        this.#pendingGrouped.add(target);
        this.scheduleFlush();
        break;
      case "TabGroupRemoved":
        // The emptied group element can outlive the last tab move.
        setTimeout(() => this.scheduleFlush(), 0);
        break;
      case "TabSelect":
        if (this.nodeOf(target).hasAttribute(ATTR.hidden)) {
          this.#expandAncestors(this.nodeOf(target));
        }
        this.scheduleFlush(); // highlight the new active path
        break;
      case "TabPinned":
        this.tree.detach(target);
        this.scheduleFlush();
        break;
      case "SSTabRestoring":
        this.store.restore(target);
        this.scheduleFlush();
        break;
      case "ZenURLBarClosed":
        if (
          this.#pendingChildPrompt &&
          window.gZenUIManager?.matchesCloseToken(this.#pendingChildPrompt.closeToken, event)
        ) {
          this.#pendingChildPrompt = null;
        }
        break;
      case "mousedown":
      case "click":
        this.#onTabButtonMouse(event);
        break;
    }
  }

  #onTabOpen(tab) {
    const tree = this.tree;
    let opener = tab.openerTab;
    if (opener?.hasAttribute("zen-glance-tab")) {
      opener = gZenGlanceManager.getTabOrGlanceParent(opener);
    }
    let parent = null;
    if (opener && !opener.closing) {
      parent = tree.nodeOf(opener);
    } else if (this.#pendingChildPrompt && !this.sync.isApplying && !tab.hasAttribute(ATTR.parent)) {
      parent = this.#pendingChildPrompt.parent;
      this.#pendingChildPrompt = null;
    }
    if (!parent || !tree.isNode(tab) || tab.hasAttribute(ATTR.parent)) {
      return;
    }
    if (!tree.isNode(parent) || parent.parentElement !== tab.parentElement) {
      return;
    }
    this.#attachAsFirstChild(tab, parent);
  }

  #attachAsFirstChild(tab, parent) {
    const tree = this.tree;
    tree.setParent(tab, parent);
    tree.setCollapsedAttr(parent, false);
    // Newer children open at the top of the parent's children (right after parent).
    if (tree.nextNode(parent) !== tab) {
      tree.moveNodesAfter([tab], parent);
    }
  }

  #onTabClose(tab) {
    const tree = this.tree;
    // Zen may already have dissolved the split group, so use the remembered mates.
    const others = (this.renderer.splitMates.get(tab) ?? []).filter(t => t.isConnected && !t.closing);
    if (others.length) {
      // The split group lives on: hand this tab's links over to another member.
      const heir = others[0];
      const isOutside = id => id && id !== tab.id && !others.some(t => t.id === id);
      const ownParentId = tab.getAttribute(ATTR.parent);
      const parentId = isOutside(ownParentId)
        ? ownParentId
        : (others.map(t => t.getAttribute(ATTR.parent)).find(isOutside) ?? null);
      const collapsed = tab.hasAttribute(ATTR.collapsed) || others.some(t => t.hasAttribute(ATTR.collapsed));
      for (const t of gBrowser.tabs) {
        if (t.getAttribute(ATTR.parent) === tab.id) {
          tree.setParent(t, heir);
        }
      }
      for (const member of others) {
        tree.setParentId(member, parentId);
        member.toggleAttribute(ATTR.collapsed, collapsed);
      }
    } else if (tab.hasAttribute(ATTR.collapsed)) {
      if (!this.#closingSubtree) {
        const descendants = tree.tabsOf(tree.descendantsOf(tab)).filter(t => t.isConnected && !t.closing);
        if (descendants.length) {
          this.#removeSubtreeTabs(descendants);
        }
      }
    } else {
      tree.promoteChildren(tab);
    }
    this.scheduleFlush();
  }

  /** A node was moved by something other than us: keep its subtree with it and re-derive its parent. */
  #onNodeMoved(node) {
    const tree = this.tree;
    if (!tree.isNode(node)) {
      return;
    }
    let descendants = tree.descendantsOf(node);
    if (descendants.some(d => d.parentElement !== node.parentElement)) {
      // Moved to another space: it leaves its tree behind.
      tree.promoteChildren(node);
      tree.setCollapsedAttr(node, false);
      descendants = [];
    } else if (descendants.length) {
      const inPlace = descendants.every((d, i) => tree.nextNode(i ? descendants[i - 1] : node) === d);
      if (!inPlace) {
        tree.moveNodesAfter(descendants, node);
      }
    }

    if (this.dnd.intent?.nodes.has(node)) {
      return; // Parent set explicitly by the drop.
    }
    const next = tree.nextNode(descendants.at(-1) ?? node);
    const nextParent = next ? tree.parentOf(next) : null;
    const oldParent = tree.parentOf(node);
    let newParent = nextParent;
    if (oldParent && tree.isInsideSubtree(node, oldParent)) {
      // Still among its siblings: keep the parent, unless the next node needs
      // a deeper one to stay attached to its own parent.
      newParent = nextParent && tree.isAncestor(oldParent, nextParent) ? nextParent : oldParent;
    }
    if (newParent !== oldParent || (!newParent && tree.parentIdOf(node)) || !gBrowser.isTab(node)) {
      // For split groups this also gives every member the same parent, so
      // whichever tab survives the split keeps the group's place.
      tree.setParent(node, newParent);
    }
  }

  /**
   * Zen mirrors tab moves into every synced window. Those replayed moves are
   * already reflected by the tree state pushed from the window the user acts in.
   */
  #isMirroredChange() {
    const active = Services.focus.activeWindow;
    return !!active && active !== window && !!active.gZenTreeTabs;
  }

  #onTabButtonMouse(event) {
    if (event.button !== 0 || !isSidebarExpanded()) {
      return;
    }
    const addButton = event.target.closest?.(".ztt-add-child-button");
    if (addButton) {
      const tab = addButton.closest?.(".tabbrowser-tab");
      if (!tab) {
        return;
      }
      // Keep the tab from being selected or dragged.
      event.stopPropagation();
      event.preventDefault();
      if (event.type === "click") {
        this.openChildTab(tab);
      }
      return;
    }
    const tab = event.target.closest?.(`.tabbrowser-tab[${ATTR.twisty}]`);
    const icon = event.target.closest?.(".tab-icon-stack");
    if (!tab || !icon || !tab.contains(icon)) {
      return;
    }
    // Keep the tab from being selected or dragged.
    event.stopPropagation();
    event.preventDefault();
    if (event.type === "click") {
      this.toggleCollapsed(this.nodeOf(tab));
    }
  }

  // ---------------------------------------------------------------- flush

  scheduleFlush() {
    if (this.#flushQueued) {
      return;
    }
    this.#flushQueued = true;
    // After the current event (and Zen's own synchronous handling) completes.
    queueMicrotask(() => this.#flush());
  }

  #flush() {
    this.#flushQueued = false;
    if (this.#stopped) {
      return;
    }
    try {
      const opens = [...this.#pendingOpens];
      this.#pendingOpens.clear();
      for (const tab of opens) {
        this.store.pull(tab);
        this.#onTabOpen(tab);
      }

      const grouped = [...this.#pendingGrouped];
      this.#pendingGrouped.clear();
      for (const tab of grouped) {
        // Folders take tabs out of the tree; split views keep them in as a group node.
        if (tab.isConnected && tab.group && !this.tree.splitGroupOf(tab)) {
          this.tree.detach(tab);
        }
      }

      const moved = new Set();
      for (const el of this.#pendingMoves) {
        if (el.isConnected) {
          moved.add(gBrowser.isTab(el) ? this.nodeOf(el) : el);
        }
      }
      this.#pendingMoves.clear();
      const sorted = [...moved].sort((a, b) =>
        a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
      );
      for (const node of sorted) {
        this.#onNodeMoved(node);
      }
    } catch (e) {
      console.error("zen-tree-tabs: flush failed", e);
    }
    this.dnd.intent = null;
    this.rebuild();
  }

  /** Re-renders and saves. Never edits links. */
  rebuild() {
    this.renderer.render(this.nodeOf(gBrowser.selectedTab));
    this.store.persistAll();
  }

  // --------------------------------------------------------- user actions

  /**
   * Opens Zen's floating new-tab URL bar (when enabled) so the tab created on
   * submit becomes the topmost child of `tab`'s node; otherwise opens a new
   * child tab directly.
   */
  openChildTab(tab) {
    const tree = this.tree;
    const parent = tree.nodeOf(tab);
    if (!tree.isNode(parent)) {
      return null;
    }
    if (window.gZenUIManager?.handleNewTab) {
      if (window.gURLBar?.hasAttribute("zen-newtab")) {
        window.gURLBar._zenHandleUrlbarClose?.();
        setTimeout(() => this.#openChildPrompt(parent), 0);
        return null;
      }
      if (this.#openChildPrompt(parent)) {
        return null;
      }
    }
    return this.#createChildTabNow(parent, tab);
  }

  #openChildPrompt(parent) {
    const closeToken = {};
    this.#pendingChildPrompt = { parent, closeToken };
    const handled = window.gZenUIManager.handleNewTab(false, false, "tab", false, closeToken);
    if (!handled) {
      if (this.#pendingChildPrompt?.closeToken === closeToken) {
        this.#pendingChildPrompt = null;
      }
      return false;
    }
    return true;
  }

  #createChildTabNow(parent, fallbackTab) {
    const tree = this.tree;
    const lead = tree.leadOf(parent) ?? fallbackTab;
    const newTab = gBrowser.addTrustedTab(BROWSER_NEW_TAB_URL, {
      userContextId: lead.userContextId,
    });
    if (newTab) {
      this.#attachAsFirstChild(newTab, parent);
      gBrowser.selectedTab = newTab;
      gURLBar?.focus();
      this.scheduleFlush();
    }
    return newTab;
  }

  setCollapsed(node, collapsed) {
    const tree = this.tree;
    if (collapsed === tree.isCollapsed(node)) {
      return;
    }
    const sectionNodes = [...(node.parentElement?.children ?? [])].filter(el => tree.isNode(el));
    this.#animateToggle(sectionNodes, () => {
      if (collapsed && tree.isAncestor(node, this.nodeOf(gBrowser.selectedTab))) {
        gBrowser.selectedTab = tree.leadOf(node);
      }
      tree.setCollapsedAttr(node, collapsed);
      this.rebuild();
    });
  }

  toggleCollapsed(node) {
    this.setCollapsed(node, !this.tree.isCollapsed(node));
  }

  setAllCollapsed(collapsed) {
    const tree = this.tree;
    const selected = this.nodeOf(gBrowser.selectedTab);
    this.#animateToggle(tree.allNodes(), () => {
      for (const node of tree.allNodes()) {
        if (node.hasAttribute(ATTR.hasChildren)) {
          if (collapsed && tree.isAncestor(node, selected) && !tree.parentOf(node)) {
            gBrowser.selectedTab = tree.leadOf(node);
          }
          tree.setCollapsedAttr(node, collapsed);
        }
      }
      this.rebuild();
    });
  }

  #expandAncestors(node) {
    const tree = this.tree;
    const sectionNodes = [...(node.parentElement?.children ?? [])].filter(el => tree.isNode(el));
    this.#animateToggle(sectionNodes, () => {
      for (let p = tree.parentOf(node), i = 0; p && i < MAX_DEPTH_WALK; p = tree.parentOf(p), i++) {
        tree.setCollapsedAttr(p, false);
      }
      this.rebuild();
    });
  }

  #animateToggle(nodes, applyChange) {
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) {
      applyChange();
      return;
    }
    const visibleBefore = new Map();
    const hiddenBefore = new Set();
    for (const el of nodes) {
      if (!el.isConnected) {
        continue;
      }
      this.#collapseAnimations.get(el)?.cancel();
      this.#collapseAnimations.delete(el);
      if (el.hasAttribute(ATTR.hidden)) {
        hiddenBefore.add(el);
      } else {
        visibleBefore.set(el, el.getBoundingClientRect().top);
      }
    }

    applyChange();

    const timing = { duration: 180, easing: "cubic-bezier(0.16, 1, 0.3, 1)", fill: "none" };
    const startAnim = (el, keyframes) => {
      if (typeof el.animate !== "function") {
        return;
      }
      const anim = el.animate(keyframes, timing);
      this.#collapseAnimations.set(el, anim);
      anim.finished.then(() => {
        if (this.#collapseAnimations.get(el) === anim) {
          this.#collapseAnimations.delete(el);
        }
      }, () => {});
    };

    // Pass 1: measure all new positions before starting compositor animations.
    const moved = [];
    const revealed = [];
    for (const el of nodes) {
      if (!el.isConnected || el.hasAttribute(ATTR.hidden)) {
        continue;
      }
      if (hiddenBefore.has(el)) {
        revealed.push(el);
      } else if (visibleBefore.has(el)) {
        const deltaY = visibleBefore.get(el) - el.getBoundingClientRect().top;
        if (Math.abs(deltaY) >= 0.5) {
          moved.push([el, deltaY]);
        }
      }
    }

    // Pass 2: launch animations.
    for (const el of revealed) {
      startAnim(el, [
        { opacity: 0, transform: "translateY(-6px)" },
        { opacity: 1, transform: "translateY(0)" },
      ]);
    }
    for (const [el, deltaY] of moved) {
      startAnim(el, [
        { transform: `translateY(${deltaY}px)` },
        { transform: "translateY(0)" },
      ]);
    }
  }

  /** "Nest Under Sibling Above": `node` becomes the last child of its previous sibling. */
  nestUnderSiblingAbove(node) {
    const tree = this.tree;
    const sibling = tree.isNode(node) && tree.previousSibling(node);
    if (!sibling) {
      return;
    }
    tree.setParent(node, sibling);
    tree.setCollapsedAttr(sibling, false);
    this.rebuild();
  }

  /** "Move Out of Parent": `node` (with its subtree) becomes its parent's next sibling. */
  moveOutOfParent(node) {
    const tree = this.tree;
    const parent = tree.isNode(node) && tree.parentOf(node);
    if (!parent) {
      return;
    }
    this.#moveSubtreeAfterTree(node, parent);
    tree.setParentId(node, tree.parentIdOf(parent));
    this.rebuild();
  }

  /** Make `node` (with its subtree) a top-level node right after its current tree. */
  detachFromTree(node) {
    const tree = this.tree;
    if (!tree.isNode(node) || !tree.parentOf(node)) {
      return;
    }
    let root = node;
    while (tree.parentOf(root)) {
      root = tree.parentOf(root);
    }
    this.#moveSubtreeAfterTree(node, root);
    tree.setParent(node, null);
    this.rebuild();
  }

  /** Moves `node`'s subtree right after the end of `ancestor`'s subtree. */
  #moveSubtreeAfterTree(node, ancestor) {
    const tree = this.tree;
    const subtree = tree.subtreeOf(node);
    const last = tree.descendantsOf(ancestor).filter(n => !subtree.includes(n)).at(-1) ?? ancestor;
    if (tree.nextNode(last) !== node) {
      tree.moveNodesAfter(subtree, last);
    }
  }

  #removeSubtreeTabs(tabs) {
    this.#closingSubtree = true;
    try {
      gBrowser.removeTabs(tabs);
    } finally {
      this.#closingSubtree = false;
    }
  }

  closeTree(node) {
    this.#removeSubtreeTabs(this.tree.tabsOf(this.tree.subtreeOf(node)));
  }

  closeChildren(node) {
    gBrowser.removeTabs(this.tree.tabsOf(this.tree.descendantsOf(node)));
  }

  // ------------------------------------- public API (other windows, tools)

  nodeOf(tab) {
    return this.tree.nodeOf(tab);
  }

  descendantsOf(node) {
    return this.tree.descendantsOf(node);
  }

  /** Called by another window when the mirrored copy of `tab` changed. */
  receiveState(tab, value) {
    this.store.receive(tab, value);
  }

  /** Called by cross-device Mozilla Sync with `tab`'s serialized tree state. */
  receiveSyncState(tab, value) {
    this.store.applyRemoteSync(tab, value);
  }

  /** Ensures every synced subtree sits contiguously after its parent and re-renders. */
  reconcileSyncedTrees() {
    const tree = this.tree;
    const nodes = tree.allNodes();
    const childrenByParent = new Map();
    const visited = new Set();
    for (const node of nodes) {
      const parent = tree.parentOf(node);
      if (parent && parent.parentElement === node.parentElement) {
        let list = childrenByParent.get(parent);
        if (!list) {
          list = [];
          childrenByParent.set(parent, list);
        }
        list.push(node);
      }
    }
    const placeSubtree = parent => {
      if (visited.has(parent)) {
        return;
      }
      visited.add(parent);
      const order = [];
      const collect = p => {
        for (const child of childrenByParent.get(p) ?? []) {
          if (visited.has(child)) {
            continue;
          }
          visited.add(child);
          order.push(child);
          collect(child);
        }
      };
      collect(parent);
      if (order.length) {
        const expectedInPlace = order.every((d, i) => tree.nextNode(i ? order[i - 1] : parent) === d);
        if (!expectedInPlace) {
          tree.moveNodesAfter(order, parent);
        }
      }
    };
    for (const node of nodes) {
      if (!tree.parentOf(node)) {
        placeSubtree(node);
      }
    }
    for (const node of nodes) {
      if (!visited.has(node)) {
        placeSubtree(node);
      }
    }
    this.rebuild();
  }

  stateOf(tab) {
    return this.store.stateOf(tab);
  }
}

this.ZenTreeTabs = ZenTreeTabs;
