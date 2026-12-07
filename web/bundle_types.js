import { app } from "../../scripts/app.js";

const MAX_SLOTS = 64;
const MIN_NODE_WIDTH = 180;
const BUNDLE_COLOR = "#FFFFFF";
const PASTE_WINDOW_MS = 400;

const NODE_BUNDLER = "BundleWires";
const NODE_UNBUNDLER = "UnbundleWires";

const DESCRIPTIONS = {
    [NODE_BUNDLER]:
        "Collects multiple inputs of any type into a single white BUNDLE wire. Dynamically expands as inputs are connected, up to 64 inputs.",
    [NODE_UNBUNDLER]:
        "Unpacks a BUNDLE wire back into individual outputs alongside a BUNDLE pass-through output.",
};

let pasteUntil = 0;
let isConfiguring = false;
let settleUntil = 0;
let configSettleTimer = null;
let syncScheduled = false;

function markPaste() {
    pasteUntil = performance.now() + PASTE_WINDOW_MS;
}

function isPasting() {
    return performance.now() <= pasteUntil;
}

function isSafeToMutateLinks() {
    return !isConfiguring && performance.now() > settleUntil;
}

function getGraphs(preferred = null) {
    const graphs = [];
    const seen = new Set();
    for (const g of [preferred, app.canvas?.graph, app.graph]) {
        if (g && !seen.has(g)) {
            seen.add(g);
            graphs.push(g);
        }
    }
    return graphs;
}

function createContext() {
    return {
        nodes: new Map(),
        links: new Map(),
        dirtyGraphs: new Set(),
    };
}

function getGraphOfNode(node, ctx = null) {
    const g = node?.graph || app.canvas?.graph || app.graph || null;
    if (g && ctx) ctx.dirtyGraphs.add(g);
    return g;
}

function getLinksOfGraph(graph) {
    if (!graph?.links) return [];
    if (graph.links instanceof Map) return [...graph.links.values()];
    return Array.isArray(graph.links) ? graph.links : Object.values(graph.links);
}

function getLink(graph, linkId, ctx = null) {
    if (linkId == null) return null;
    const key = `${graph?.id ?? "root"}:${linkId}`;
    if (ctx?.links.has(key)) return ctx.links.get(key);

    for (const g of getGraphs(graph)) {
        const map = g?.links;
        if (!map) continue;
        const found = typeof map.get === "function" ? map.get(linkId) : map[linkId];
        if (found) {
            ctx?.links.set(key, found);
            return found;
        }
    }
    ctx?.links.set(key, null);
    return null;
}

function getNode(graph, nodeId, ctx = null) {
    if (nodeId == null) return null;
    const key = `${graph?.id ?? "root"}:${nodeId}`;
    if (ctx?.nodes.has(key)) return ctx.nodes.get(key);

    for (const g of getGraphs(graph)) {
        const found = g?.getNodeById?.(nodeId);
        if (found) {
            ctx?.nodes.set(key, found);
            return found;
        }
    }
    ctx?.nodes.set(key, null);
    return null;
}

function walkNodes(rootGraph, visit, visited = new Set(), ctx = null) {
    if (!rootGraph || visited.has(rootGraph)) return;
    visited.add(rootGraph);

    const nodes = rootGraph._nodes || rootGraph.nodes || [];
    for (const node of nodes) {
        if (!node) continue;
        if (ctx && node.id != null) {
            ctx.nodes.set(`${rootGraph.id ?? "root"}:${node.id}`, node);
        }
        visit(node, rootGraph);
        if (node.subgraph) {
            walkNodes(node.subgraph, visit, visited, ctx);
        }
    }
}

function getSlotLinks(slot) {
    if (!slot?.links) return [];
    if (Array.isArray(slot.links)) return slot.links.filter((id) => id != null);
    if (slot.links instanceof Set) return [...slot.links].filter((id) => id != null);
    return [];
}

function isBundleType(t) {
    return typeof t === "string" && t.trim().toUpperCase() === "BUNDLE";
}

function isReroute(node) {
    if (!node) return false;
    if (node.isReroute) return true;
    const name = String(node.type || node.comfyClass || node.constructor?.name || "");
    return name === "Reroute" || name.includes("Reroute");
}

function isSubgraphIn(node, link) {
    if (link && (link.origin_id === -10 || link.origin_id === "-10")) return true;
    if (!node) return false;
    if (node.id === -10 || node.id === "-10") return true;
    return String(node.type || node.comfyClass || node.constructor?.name || "").includes("SubgraphInput");
}

function isSubgraphOut(node, link) {
    if (link && (link.target_id === -20 || link.target_id === "-20")) return true;
    if (!node) return false;
    if (node.id === -20 || node.id === "-20") return true;
    return String(node.type || node.comfyClass || node.constructor?.name || "").includes("SubgraphOutput");
}

function findSubgraphNode(subgraph, ctx = null) {
    if (!subgraph) return null;
    if (subgraph.subgraphNode) return subgraph.subgraphNode;
    if (subgraph.subgraph_node) return subgraph.subgraph_node;

    let match = null;
    for (const g of getGraphs()) {
        walkNodes(g, (n) => {
            if (!match && n.subgraph === subgraph) match = n;
        }, new Set(), ctx);
        if (match) break;
    }
    return match;
}

function matchSlot(slots, candidate, fallback) {
    if (!Array.isArray(slots) || !candidate) return fallback;
    if (candidate.id != null) {
        const idx = slots.findIndex((s) => s.id === candidate.id);
        if (idx !== -1) return idx;
    }
    if (candidate.name != null) {
        const lower = String(candidate.name).toLowerCase();
        const idx = slots.findIndex((s) => String(s.name || "").toLowerCase() === lower);
        if (idx !== -1) return idx;
    }
    return fallback;
}

function traceUpstream(node, inputIdx, visited = new Set(), ctx = null) {
    if (!node) return null;
    const graph = getGraphOfNode(node, ctx);
    const key = `${graph?.id ?? "root"}:${node.id}:in:${inputIdx}`;
    if (visited.has(key)) return null;
    visited.add(key);

    const slot = node.inputs?.[inputIdx];
    if (!slot || slot.link == null) return null;

    const link = getLink(graph, slot.link, ctx);
    if (!link) return null;

    const origin = getNode(graph, link.origin_id, ctx);

    if (isSubgraphIn(origin, link)) {
        const sg = origin?.graph || graph;
        const sgNode = findSubgraphNode(sg, ctx);
        if (!sgNode) return null;
        const sgSlot = sg?.inputs?.[link.origin_slot];
        const parentIdx = sgSlot && Array.isArray(sgNode.inputs)
            ? matchSlot(sgNode.inputs, sgSlot, link.origin_slot)
            : link.origin_slot;
        return traceUpstream(sgNode, parentIdx, visited, ctx);
    }

    if (!origin) return null;
    if (isReroute(origin)) {
        return traceUpstream(origin, 0, visited, ctx);
    }

    const outSlot = origin.outputs?.[link.origin_slot] || null;
    if (origin.subgraph) {
        const innerSg = origin.subgraph;
        const innerSgSlot = innerSg.outputs?.[link.origin_slot];
        const innerIdx = innerSgSlot && Array.isArray(innerSg.outputs)
            ? matchSlot(innerSg.outputs, innerSgSlot, link.origin_slot)
            : link.origin_slot;

        const sgNodes = innerSg._nodes || innerSg.nodes || [];
        for (const sn of sgNodes) {
            if (!Array.isArray(sn.outputs)) continue;
            for (let oi = 0; oi < sn.outputs.length; oi++) {
                for (const lid of getSlotLinks(sn.outputs[oi])) {
                    const slink = getLink(innerSg, lid, ctx);
                    if (!slink) continue;
                    const tnode = getNode(innerSg, slink.target_id, ctx);
                    if (!isSubgraphOut(tnode, slink)) continue;
                    if (slink.target_slot === innerIdx || slink.target_slot === link.origin_slot) {
                        if (isReroute(sn)) {
                            const up = traceUpstream(sn, 0, new Set(visited), ctx);
                            if (up) return { ...up, boundarySlot: up.boundarySlot || outSlot };
                        }
                        return {
                            node: sn,
                            slotIndex: oi,
                            link: slink,
                            graph: getGraphOfNode(sn, ctx),
                            boundarySlot: outSlot,
                        };
                    }
                }
            }
        }
    }

    return {
        node: origin,
        slotIndex: link.origin_slot,
        link,
        graph: getGraphOfNode(origin, ctx),
        boundarySlot: outSlot,
    };
}

function formatLabel(raw, fallback, uppercase) {
    const str = raw != null ? String(raw).trim() : "";
    const base = str || fallback;
    const cleaned = base.replace(/\s+/g, "_");
    return uppercase ? cleaned.toUpperCase() : cleaned.toLowerCase();
}

function isGenericSlotName(val) {
    return typeof val !== "string" || val.trim() === "" || /^(output|input)_\d+$/i.test(val.trim());
}

function getUpstreamInfo(node, inputIdx, ctx = null) {
    const traced = traceUpstream(node, inputIdx, new Set(), ctx);
    if (!traced) return { type: "*", name: null };

    const outSlot = traced.node?.outputs?.[traced.slotIndex];
    const bSlot = traced.boundarySlot;
    if (!outSlot && !bSlot) return { type: "*", name: null };

    const rawType = outSlot?.type ?? bSlot?.type;
    const type = !rawType || rawType === "*" ? "*" : String(rawType).trim();

    const candidates = [
        !isGenericSlotName(outSlot?.label) ? outSlot.label : null,
        !isGenericSlotName(bSlot?.label) ? bSlot.label : null,
        !isGenericSlotName(outSlot?.name) ? outSlot.name : null,
        !isGenericSlotName(bSlot?.name) ? bSlot.name : null,
        outSlot?.label,
        bSlot?.label,
        outSlot?.name,
        bSlot?.name,
    ].filter((v) => typeof v === "string" && v.trim() !== "");

    const nonType = candidates.find(
        (c) => type === "*" || c.trim().toLowerCase() !== type.toLowerCase()
    );
    const chosen = (nonType || candidates[0] || (type !== "*" ? type : "")).trim() || null;

    return { type, name: chosen };
}

function applyWildcardStyle(slot) {
    if (!slot) return;
    slot.type = "*";
    const color = LGraphCanvas?.link_type_colors?.["*"] || app.canvas?.default_connection_color_byType?.["*"];
    if (color) {
        slot.color_on = color;
        slot.color_off = color;
    } else {
        delete slot.color_on;
        delete slot.color_off;
    }
}

function applyBundleStyle(slot) {
    if (!slot) return;
    slot.color_on = BUNDLE_COLOR;
    slot.color_off = BUNDLE_COLOR;
}

function registerBundleColor() {
    if (typeof LGraphCanvas !== "undefined" && LGraphCanvas.link_type_colors) {
        LGraphCanvas.link_type_colors.BUNDLE = BUNDLE_COLOR;
    }
    if (app?.canvas?.default_connection_color_byType) {
        app.canvas.default_connection_color_byType.BUNDLE = BUNDLE_COLOR;
    }
    if (app?.canvas?.default_link_color_by_type) {
        app.canvas.default_link_color_by_type.BUNDLE = BUNDLE_COLOR;
    }
}

function colorBundleLinks(graph, ctx = null) {
    if (!graph) return;
    for (const link of getLinksOfGraph(graph)) {
        if (!link) continue;
        const origin = getNode(graph, link.origin_id, ctx);
        const target = getNode(graph, link.target_id, ctx);
        const oSlot = origin?.outputs?.[link.origin_slot];
        const tSlot = target?.inputs?.[link.target_slot];
        const rerouteSrc = isReroute(origin) ? traceUpstream(origin, 0, new Set(), ctx) : null;
        const rerouteSlot = rerouteSrc?.node?.outputs?.[rerouteSrc?.slotIndex];

        if (
            isBundleType(link.type) ||
            isBundleType(oSlot?.type) ||
            isBundleType(tSlot?.type) ||
            isBundleType(rerouteSlot?.type)
        ) {
            link.color = BUNDLE_COLOR;
        }
    }
    ctx?.dirtyGraphs.add(graph);
}

function flushContext(ctx) {
    if (!ctx) return;
    registerBundleColor();
    for (const g of ctx.dirtyGraphs) {
        colorBundleLinks(g, ctx);
        g.setDirtyCanvas?.(true, true);
    }
    ctx.dirtyGraphs.clear();
}

function growNodeToFit(node, ctx = null) {
    if (!node || typeof node.computeSize !== "function" || typeof node.setSize !== "function") {
        return;
    }

    const apply = () => {
        const req = node.computeSize();
        if (!Array.isArray(req) || req.length < 2) return;

        const curW = typeof node.size?.[0] === "number" ? node.size[0] : MIN_NODE_WIDTH;
        const curH = typeof node.size?.[1] === "number" ? node.size[1] : 0;

        const targetW = Math.max(MIN_NODE_WIDTH, curW, req[0] || 0);
        const targetH = Math.max(curH, req[1] || 0);

        if (targetW > curW || targetH > curH) {
            node.setSize([targetW, targetH]);
        }

        const g = getGraphOfNode(node, ctx);
        if (ctx && g) ctx.dirtyGraphs.add(g);
        else node.setDirtyCanvas?.(true, true);
    };

    apply();
    requestAnimationFrame(apply);
}

function refitHeightToOutputs(node, ctx = null) {
    if (!node || typeof node.computeSize !== "function" || typeof node.setSize !== "function") {
        return;
    }

    const apply = () => {
        const req = node.computeSize();
        if (!Array.isArray(req) || req.length < 2) return;

        const curW = typeof node.size?.[0] === "number" ? node.size[0] : MIN_NODE_WIDTH;
        const curH = typeof node.size?.[1] === "number" ? node.size[1] : 0;

        const targetW = Math.max(MIN_NODE_WIDTH, curW, req[0] || 0);
        const targetH = Math.max(0, req[1] || 0);

        if (targetW !== curW || targetH !== curH) {
            node.setSize([targetW, targetH]);
        }

        const g = getGraphOfNode(node, ctx);
        if (ctx && g) ctx.dirtyGraphs.add(g);
        else node.setDirtyCanvas?.(true, true);
    };

    apply();
    requestAnimationFrame(apply);
}

function removeLinkRecord(graph, linkId, ctx = null) {
    for (const g of [graph, app.graph]) {
        if (!g?.links) continue;
        if (g.links instanceof Map) g.links.delete(linkId);
        else if (typeof g.links === "object") delete g.links[linkId];
    }
    if (ctx) ctx.links.delete(`${graph?.id ?? "root"}:${linkId}`);
}

function detachSlotLinks(slot, graph, ctx = null) {
    if (!slot) return;
    for (const linkId of [...getSlotLinks(slot)]) {
        const link = getLink(graph, linkId, ctx);
        if (link) {
            const target = getNode(graph, link.target_id, ctx);
            if (target?.inputs?.[link.target_slot]?.link === linkId) {
                target.inputs[link.target_slot].link = null;
            }
            removeLinkRecord(graph, linkId, ctx);
            if (target && ctx) ctx.dirtyGraphs.add(getGraphOfNode(target, ctx));
        }
    }
    slot.links = [];
    if (graph && ctx) ctx.dirtyGraphs.add(graph);
}

/* ---------------- BUNDLER LOGIC ---------------- */

function syncBundlerInputs(bundlerNode) {
    bundlerNode.inputs = bundlerNode.inputs || [];
    if (bundlerNode.inputs.length === 0) bundlerNode.addInput("input_1", "*");

    while (bundlerNode.inputs.length < MAX_SLOTS) {
        const last = bundlerNode.inputs[bundlerNode.inputs.length - 1];
        if (last?.link != null) {
            bundlerNode.addInput(`input_${bundlerNode.inputs.length + 1}`, "*");
        } else {
            break;
        }
    }

    while (bundlerNode.inputs.length > 1) {
        const lastIdx = bundlerNode.inputs.length - 1;
        const prevIdx = bundlerNode.inputs.length - 2;
        if (bundlerNode.inputs[lastIdx]?.link == null && bundlerNode.inputs[prevIdx]?.link == null) {
            bundlerNode.removeInput(lastIdx);
        } else {
            break;
        }
    }
}

function syncBundlerOutput(bundlerNode) {
    const out = bundlerNode?.outputs?.[0];
    if (!out) return;
    bundlerNode.properties = bundlerNode.properties || {};
    const cur = typeof out.label === "string" ? out.label.trim() : "";
    if (cur && cur !== "BUNDLE" && !/^output_\d+$/i.test(cur)) {
        bundlerNode.properties.customOutputLabel = cur;
    } else if (cur === "BUNDLE") {
        delete bundlerNode.properties.customOutputLabel;
    }
    out.type = "BUNDLE";
    out.label = bundlerNode.properties.customOutputLabel || "BUNDLE";
    applyBundleStyle(out);
}

function computeBundlerState(bundlerNode, ctx = null) {
    const metaMap = {};
    const items = [];

    for (let i = 0; i < bundlerNode.inputs.length; i++) {
        const slot = bundlerNode.inputs[i];
        const connected = Boolean(slot && slot.link != null);
        const info = connected ? getUpstreamInfo(bundlerNode, i, ctx) : { type: "*", name: null };

        slot.name = `input_${i + 1}`;
        slot.label = formatLabel(info.name, `input_${i + 1}`, false);
        applyWildcardStyle(slot);

        if (info.name) {
            metaMap[`input_${i + 1}`] = formatLabel(info.name, `input_${i + 1}`, false);
        }
        if (connected) {
            items.push({ type: info.type, name: info.name });
        }
    }

    bundlerNode.properties = bundlerNode.properties || {};
    bundlerNode.properties.wireMeta = metaMap;
    const widget = bundlerNode.widgets?.find((w) => w.name === "wire_meta");
    if (widget) widget.value = JSON.stringify(metaMap);

    return items.length > 0 ? items : [{ type: "*", name: null }];
}

function syncBundler(bundlerNode, ctx = null) {
    if (!bundlerNode || bundlerNode.comfyClass !== NODE_BUNDLER) return;
    syncBundlerOutput(bundlerNode);
    syncBundlerInputs(bundlerNode);
    computeBundlerState(bundlerNode, ctx);
    growNodeToFit(bundlerNode, ctx);
}

/* ---------------- UNBUNDLER LOGIC ---------------- */

function syncActiveIndicesWidget(node, activeIndices) {
    if (!Array.isArray(node?.widgets)) return;
    const idxWidget = node.widgets.find((w) => w.name === "active_item_indices");
    if (idxWidget) {
        idxWidget.value = Array.isArray(activeIndices) ? JSON.stringify(activeIndices) : "";
        idxWidget.hidden = true;
        idxWidget.computeSize = () => [0, -4];
    }
}

function collectOutboundLinksBySlot(unbundlerNode, graph, ctx = null) {
    const bySlot = new Map();
    if (!unbundlerNode) return bySlot;

    const seenLinks = new Set();
    for (const g of getGraphs(graph)) {
        for (const link of getLinksOfGraph(g)) {
            if (!link || link.id == null || seenLinks.has(link.id)) continue;
            if (link.origin_id !== unbundlerNode.id && String(link.origin_id) !== String(unbundlerNode.id)) {
                continue;
            }
            seenLinks.add(link.id);

            const slotIdx = Number(link.origin_slot);
            if (Number.isInteger(slotIdx) && slotIdx >= 0) {
                if (!bySlot.has(slotIdx)) bySlot.set(slotIdx, []);
                bySlot.get(slotIdx).push(link.id);
                ctx?.links?.set(`${g?.id ?? "root"}:${link.id}`, link);
            }
        }
    }

    return bySlot;
}

function mapLinksToPreviousSlots(prevOutputs, graphLinksBySlot) {
    const mergedByOldSlot = new Map();
    const maxSlots = Math.max(prevOutputs.length, ...graphLinksBySlot.keys(), -1) + 1;

    for (let idx = 0; idx < maxSlots; idx++) {
        const slotLinks = idx < prevOutputs.length ? getSlotLinks(prevOutputs[idx]) : [];
        const graphLinks = graphLinksBySlot.get(idx) || [];
        const combined = [...new Set([...slotLinks, ...graphLinks])];
        if (combined.length > 0) {
            mergedByOldSlot.set(idx, combined);
        }
    }
    return mergedByOldSlot;
}

function getConnectedInputIndex(bundlerNode, connectedOrdinal) {
    if (!bundlerNode || !Array.isArray(bundlerNode.inputs)) return -1;
    let seen = 0;
    for (let i = 0; i < bundlerNode.inputs.length; i++) {
        if (bundlerNode.inputs[i]?.link != null) {
            if (seen === connectedOrdinal) return i;
            seen += 1;
        }
    }
    return -1;
}

function resolveOriginBundler(node, outSlotIdx = 0, visited = new Set(), ctx = null) {
    if (!node) return null;
    const g = getGraphOfNode(node, ctx);
    const key = `${g?.id ?? "root"}:${node.id}:out:${outSlotIdx}`;
    if (visited.has(key)) return null;
    const nextVisited = new Set(visited);
    nextVisited.add(key);

    if (node.comfyClass === NODE_BUNDLER) {
        if (!outSlotIdx) return node;
        const slot = node.outputs?.[outSlotIdx];
        const ord = typeof slot?._bundleItemIndex === "number" ? slot._bundleItemIndex : outSlotIdx - 1;
        const inIdx = getConnectedInputIndex(node, ord);
        if (inIdx === -1) return null;
        const up = traceUpstream(node, inIdx, nextVisited, ctx);
        return up?.node ? resolveOriginBundler(up.node, up.slotIndex, nextVisited, ctx) : null;
    }

    if (node.comfyClass === NODE_UNBUNDLER) {
        const up = traceUpstream(node, 0, nextVisited, ctx);
        if (!up?.node) return null;

        // Pass-through BUNDLE is always slot 0 on UnbundleWires
        if (outSlotIdx === 0) {
            return resolveOriginBundler(up.node, up.slotIndex, nextVisited, ctx);
        }

        const srcBundler = resolveOriginBundler(up.node, up.slotIndex, nextVisited, ctx);
        if (!srcBundler || srcBundler.comfyClass !== NODE_BUNDLER) return null;

        const slot = node.outputs?.[outSlotIdx];
        const ord = typeof slot?._bundleItemIndex === "number" ? slot._bundleItemIndex : outSlotIdx - 1;
        const inIdx = getConnectedInputIndex(srcBundler, ord);
        if (inIdx === -1) return null;
        const nested = traceUpstream(srcBundler, inIdx, nextVisited, ctx);
        return nested?.node ? resolveOriginBundler(nested.node, nested.slotIndex, nextVisited, ctx) : null;
    }

    return null;
}

function resolveUpstreamItems(unbundlerNode, visited = new Set(), ctx = null) {
    if (!unbundlerNode) return null;
    const g = getGraphOfNode(unbundlerNode, ctx);
    const key = `${g?.id ?? "root"}:${unbundlerNode.id}`;
    if (visited.has(key)) return null;
    const nextVisited = new Set(visited);
    nextVisited.add(key);

    const up = traceUpstream(unbundlerNode, 0, nextVisited, ctx);
    if (!up?.node) return null;

    if (up.node.comfyClass === NODE_BUNDLER) {
        syncBundlerInputs(up.node);
        return computeBundlerState(up.node, ctx);
    }

    if (up.node.comfyClass === NODE_UNBUNDLER) {
        const srcBundler = resolveOriginBundler(up.node, up.slotIndex, nextVisited, ctx);
        if (srcBundler?.comfyClass === NODE_BUNDLER) {
            syncBundlerInputs(srcBundler);
            return computeBundlerState(srcBundler, ctx);
        }
        if (Array.isArray(up.node.properties?.wireItems) && up.node.properties.wireItems.length > 0) {
            return up.node.properties.wireItems;
        }
    }

    return null;
}

function sanitizeCustomLabels(rawLabels, items) {
    if (!rawLabels || typeof rawLabels !== "object") return {};
    const autoLabels = new Set(
        items.map((item, idx) => formatLabel(item?.name, `output_${idx + 1}`, true))
    );
    const cleaned = {};
    for (const [key, val] of Object.entries(rawLabels)) {
        const idx = Number(key);
        if (!Number.isInteger(idx) || idx < 0 || idx >= items.length) continue;
        if (typeof val !== "string") continue;
        const trimmed = val.trim();
        if (!trimmed) continue;
        const upper = trimmed.toUpperCase();
        const isBundleItem = isBundleType(items[idx]?.type);
        if (!isBundleItem && upper === "BUNDLE") continue;
        if (autoLabels.has(upper) && upper !== formatLabel(items[idx]?.name, `output_${idx + 1}`, true)) {
            continue;
        }
        cleaned[idx] = trimmed;
    }
    return cleaned;
}

function parseSavedActiveIndices(node, itemCount) {
    const widget = node?.widgets?.find((w) => w.name === "active_item_indices");
    if (!widget || typeof widget.value !== "string" || !widget.value.trim()) return null;
    try {
        const parsed = JSON.parse(widget.value);
        if (!Array.isArray(parsed)) return null;
        return parsed.filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < itemCount);
    } catch {
        return null;
    }
}

function renderUnbundlerOutputs(unbundlerNode, ctx = null) {
    if (!unbundlerNode || unbundlerNode.comfyClass !== NODE_UNBUNDLER) return;

    unbundlerNode.properties = unbundlerNode.properties || {};
    if (typeof unbundlerNode.properties.hideUnusedOutputs !== "boolean") {
        unbundlerNode.properties.hideUnusedOutputs = false;
    }

    if (unbundlerNode.inputs?.[0]) {
        applyBundleStyle(unbundlerNode.inputs[0]);
    }

    const hideUnused = Boolean(unbundlerNode.properties.hideUnusedOutputs);
    const items = Array.isArray(unbundlerNode.properties.wireItems)
        ? unbundlerNode.properties.wireItems.slice(0, MAX_SLOTS)
        : [];
    const customLabels = sanitizeCustomLabels(unbundlerNode.properties.customOutputLabels, items);
    unbundlerNode.properties.customOutputLabels = customLabels;

    const graph = getGraphOfNode(unbundlerNode, ctx);
    const prevOutputs = Array.isArray(unbundlerNode.outputs) ? unbundlerNode.outputs : [];
    const graphLinksBySlot = collectOutboundLinksBySlot(unbundlerNode, graph, ctx);
    const linksByOldSlot = mapLinksToPreviousSlots(prevOutputs, graphLinksBySlot);

    const savedActiveIndices = hideUnused ? parseSavedActiveIndices(unbundlerNode, items.length) : null;
    let passSlotLinks = [];
    const itemSlotLinks = new Map();
    const linkedItemIndices = new Set();

    const hasLeadingPassSlot =
        prevOutputs[0]?._bundleItemIndex === -1 ||
        prevOutputs[0]?.name === "BUNDLE" ||
        isBundleType(prevOutputs[0]?.type);

    const slotCount = Math.max(prevOutputs.length, ...linksByOldSlot.keys(), -1) + 1;
    for (let i = 0; i < slotCount; i++) {
        const slot = prevOutputs[i] || null;
        const links = linksByOldSlot.get(i) || [];

        const isPassSlot =
            slot?._bundleItemIndex === -1 ||
            (slot?._bundleItemIndex == null && i === 0 && hasLeadingPassSlot);

        if (isPassSlot) {
            passSlotLinks = [...new Set([...passSlotLinks, ...links])];
            continue;
        }

        const itemOffset = hasLeadingPassSlot && i > 0 ? i - 1 : i;
        const itemIdx =
            typeof slot?._bundleItemIndex === "number" && slot._bundleItemIndex >= 0
                ? slot._bundleItemIndex
                : (savedActiveIndices && itemOffset >= 0 && itemOffset < savedActiveIndices.length
                    ? savedActiveIndices[itemOffset]
                    : itemOffset);

        if (itemIdx >= 0 && itemIdx < items.length) {
            const existing = itemSlotLinks.get(itemIdx) || [];
            itemSlotLinks.set(itemIdx, [...new Set([...existing, ...links])]);
            if (links.length > 0) {
                linkedItemIndices.add(itemIdx);
            }
        }
    }

    const activeItemIndices = [];
    for (let idx = 0; idx < items.length; idx++) {
        if (!hideUnused || linkedItemIndices.has(idx)) {
            activeItemIndices.push(idx);
        }
    }

    syncActiveIndicesWidget(unbundlerNode, hideUnused ? activeItemIndices : null);

    if (isSafeToMutateLinks()) {
        const activeSet = new Set(activeItemIndices);
        for (const [idx, links] of itemSlotLinks.entries()) {
            if (!activeSet.has(idx)) {
                detachSlotLinks({ links }, graph, ctx);
            }
        }
    }

    const nextOutputs = [
        {
            name: "BUNDLE",
            label: "BUNDLE",
            type: "BUNDLE",
            links: [...passSlotLinks],
            _bundleItemIndex: -1,
            color_on: BUNDLE_COLOR,
            color_off: BUNDLE_COLOR,
        },
    ];

    for (const itemIdx of activeItemIndices) {
        const info = items[itemIdx] || { type: "*", name: null };
        const isItemBundle = isBundleType(info.type);
        const type = isItemBundle ? "BUNDLE" : (info.type || "*");
        const autoLabel = formatLabel(info.name, `output_${itemIdx + 1}`, true);

        let label = customLabels[itemIdx] || autoLabel;
        if (!isItemBundle && String(label).trim().toUpperCase() === "BUNDLE") {
            label = `OUTPUT_${itemIdx + 1}`;
        }

        const slotObj = {
            name: label,
            label,
            type,
            links: [...(itemSlotLinks.get(itemIdx) || [])],
            _bundleItemIndex: itemIdx,
        };

        if (isItemBundle) {
            applyBundleStyle(slotObj);
        }
        nextOutputs.push(slotObj);
    }

    unbundlerNode.outputs = nextOutputs;

    for (let outIdx = 0; outIdx < unbundlerNode.outputs.length; outIdx++) {
        const slot = unbundlerNode.outputs[outIdx];
        for (const linkId of [...getSlotLinks(slot)]) {
            const link = getLink(graph, linkId, ctx);
            if (!link) continue;
            if (link.origin_id === unbundlerNode.id) {
                link.origin_slot = outIdx;
                if (isSafeToMutateLinks()) {
                    link.type = slot.type;
                }
            }
        }
    }
    growNodeToFit(unbundlerNode, ctx);
}

function resetPastedUnbundler(node, ctx = null) {
    if (!node || node.comfyClass !== NODE_UNBUNDLER) return false;
    node._bundleJustPasted = false;

    if (node.inputs?.[0]?.link != null) {
        syncUnbundler(node, ctx);
        return true;
    }

    node.properties = node.properties || {};
    node.properties.wireItems = [];
    node.properties.customOutputLabels = {};
    node.properties.hideUnusedOutputs = false;
    node.outputs = [
        {
            name: "BUNDLE",
            label: "BUNDLE",
            type: "BUNDLE",
            links: [],
            _bundleItemIndex: -1,
            color_on: BUNDLE_COLOR,
            color_off: BUNDLE_COLOR,
        },
    ];

    if (node.inputs?.[0]) {
        applyBundleStyle(node.inputs[0]);
    }
    syncActiveIndicesWidget(node, null);
    growNodeToFit(node, ctx);
    return true;
}

function syncUnbundler(node, ctx = null) {
    if (!node || node.comfyClass !== NODE_UNBUNDLER) return;

    if (node._bundleJustPasted) {
        resetPastedUnbundler(node, ctx);
        return;
    }

    node.properties = node.properties || {};
    const resolved = resolveUpstreamItems(node, new Set(), ctx);

    if (resolved && resolved.length > 0) {
        const nextItems = resolved.slice(0, MAX_SLOTS).map(({ type, name }) => ({ type, name }));
        node.properties.wireItems = nextItems;
        node.properties.customOutputLabels = sanitizeCustomLabels(
            node.properties.customOutputLabels,
            nextItems
        );
    } else if (
        (!Array.isArray(node.properties.wireItems) || node.properties.wireItems.length === 0) &&
        !isConfiguring &&
        (!Array.isArray(node.outputs) || node.outputs.length === 0)
    ) {
        node.properties.wireItems = [{ type: "*", name: null }];
    }

    renderUnbundlerOutputs(node, ctx);
}

/* ---------------- GRAPH SYNC & HOOKS ---------------- */

function syncAll(preferredGraph = null) {
    const ctx = createContext();
    const bundlers = [];
    const unbundlers = [];
    const seen = new Set();

    for (const g of getGraphs(preferredGraph)) {
        walkNodes(g, (node) => {
            if (seen.has(node)) return;
            seen.add(node);
            if (node.comfyClass === NODE_BUNDLER) bundlers.push(node);
            else if (node.comfyClass === NODE_UNBUNDLER) {
                attachUnbundlerHooks(node);
                unbundlers.push(node);
            }
        }, new Set(), ctx);
    }

    for (const b of bundlers) syncBundler(b, ctx);
    for (let pass = 0; pass < unbundlers.length + 1; pass++) {
        const before = unbundlers.map((u) => JSON.stringify((u.outputs || []).map((o) => [o.name, o.type, o._bundleItemIndex])));
        for (const u of unbundlers) syncUnbundler(u, ctx);
        const after = unbundlers.map((u) => JSON.stringify((u.outputs || []).map((o) => [o.name, o.type, o._bundleItemIndex])));
        if (before.every((v, idx) => v === after[idx])) break;
    }

    for (const g of ctx.dirtyGraphs) colorBundleLinks(g, ctx);
    flushContext(ctx);
}

function scheduleSync(preferredGraph = null) {
    if (syncScheduled) return;
    syncScheduled = true;
    requestAnimationFrame(() => {
        syncScheduled = false;
        syncAll(preferredGraph);
    });
}

function attachUnbundlerHooks(node) {
    if (node._bundleHooksAttached) return;
    node._bundleHooksAttached = true;

    const origConn = node.onConnectionsChange;
    node.onConnectionsChange = function (...args) {
        const res = origConn?.apply(this, args);
        growNodeToFit(this);
        if (!isConfiguring) scheduleSync(this.graph);
        return res;
    };

    const origPaste = node.onPaste;
    node.onPaste = function (...args) {
        markPaste();
        this._bundleJustPasted = true;
        const res = origPaste?.apply(this, args);
        resetPastedUnbundler(this);
        return res;
    };

    const origConfigure = node.onConfigure;
    node.onConfigure = function (...args) {
        const res = origConfigure?.apply(this, args);
        if (this._bundleJustPasted || (isPasting() && this.inputs?.[0]?.link == null)) {
            resetPastedUnbundler(this);
        }
        return res;
    };

    const origMenu = node.getExtraMenuOptions;
    node.getExtraMenuOptions = function (_canvas, options) {
        origMenu?.apply(this, arguments);
        const hide = Boolean(this.properties?.hideUnusedOutputs);

        options.push(
            null,
            {
                content: `${hide ? "✓ " : "  "}Unbundle: Hide Unused Outputs`,
                callback: () => {
                    this.properties.hideUnusedOutputs = !hide;
                    syncUnbundler(this);
                    refitHeightToOutputs(this);
                    scheduleSync(this.graph);
                },
            }
        );
    };
}

function installCanvasHooks() {
    if (!window._bundleKeyPasteHook) {
        window._bundleKeyPasteHook = true;
        window.addEventListener("paste", markPaste, true);
        window.addEventListener("keydown", (e) => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v") markPaste();
        }, true);
    }

    const proto = typeof LGraphCanvas !== "undefined" ? LGraphCanvas.prototype : null;
    for (const target of [app.canvas, proto].filter(Boolean)) {
        if (!target._bundlePasteWrapped && typeof target.pasteFromClipboard === "function") {
            target._bundlePasteWrapped = true;
            const orig = target.pasteFromClipboard;
            target.pasteFromClipboard = function (...args) {
                markPaste();
                const graph = this.graph || app.graph;
                const beforeIds = new Set((graph?._nodes || graph?.nodes || []).map((n) => n?.id));
                const res = orig.apply(this, args);
                for (const n of (graph?._nodes || graph?.nodes || [])) {
                    if (n?.comfyClass === NODE_UNBUNDLER && !beforeIds.has(n.id)) {
                        n._bundleJustPasted = true;
                        resetPastedUnbundler(n);
                    }
                }
                requestAnimationFrame(() => {
                    for (const n of (graph?._nodes || graph?.nodes || [])) {
                        if (n?.comfyClass === NODE_UNBUNDLER && n._bundleJustPasted) {
                            resetPastedUnbundler(n);
                        }
                    }
                });
                return res;
            };
        }

        if (!target._bundleDrawWrapped && typeof target.drawNode === "function") {
            target._bundleDrawWrapped = true;
            const origDraw = target.drawNode;
            target.drawNode = function (node, ctx) {
                if (
                    node?.comfyClass === NODE_UNBUNDLER &&
                    !node.graph &&
                    Array.isArray(node.outputs) &&
                    node.outputs.length > 1
                ) {
                    const origOuts = node.outputs;
                    node.outputs = origOuts.slice(0, 1);
                    try {
                        return origDraw.call(this, node, ctx);
                    } finally {
                        node.outputs = origOuts;
                    }
                }
                return origDraw.call(this, node, ctx);
            };
        }
    }

    if (app.canvas && !app.canvas._bundleNavWrapped) {
        app.canvas._bundleNavWrapped = true;
        for (const fnName of ["setGraph", "openSubgraph"]) {
            const orig = app.canvas[fnName];
            if (typeof orig === "function") {
                app.canvas[fnName] = function (...args) {
                    const res = orig.apply(this, args);
                    scheduleSync(this.graph);
                    return res;
                };
            }
        }
    }
}

app.registerExtension({
    name: "comfyui.bundle.wires",

    async beforeRegisterNodeDef(nodeType, nodeData) {
        const cls = nodeData?.name;
        if (cls === NODE_BUNDLER) {
            nodeType.description = DESCRIPTIONS[cls];
            if (nodeData) {
                nodeData.description = DESCRIPTIONS[cls];
                if (nodeData.input?.optional) {
                    nodeData.input.optional = {
                        input_1: nodeData.input.optional.input_1 || ["*", {}],
                    };
                }
                if (Array.isArray(nodeData.input_order?.optional)) {
                    nodeData.input_order.optional = ["input_1"];
                }
            }
        } else if (cls === NODE_UNBUNDLER) {
            nodeType.description = DESCRIPTIONS[cls];
            if (nodeData) {
                nodeData.description = DESCRIPTIONS[cls];
                if (Array.isArray(nodeData.output)) nodeData.output = ["*"];
                if (Array.isArray(nodeData.output_name)) nodeData.output_name = ["OUTPUT_1"];
                if (Array.isArray(nodeData.output_is_list)) nodeData.output_is_list = [false];
            }
        }
    },

    async nodeCreated(node) {
        installCanvasHooks();

        if (node.comfyClass === NODE_BUNDLER) {
            node.description = DESCRIPTIONS[NODE_BUNDLER];
            node.properties = node.properties || {};
            syncBundlerOutput(node);
            node.inputs = node.inputs || [];
            while (node.inputs.length > 1) node.removeInput(node.inputs.length - 1);
            if (node.inputs.length === 0) node.addInput("input_1", "*");
            node.inputs[0].name = "input_1";
            node.inputs[0].label = "input_1";
            applyWildcardStyle(node.inputs[0]);

            const origConn = node.onConnectionsChange;
            node.onConnectionsChange = function (...args) {
                const res = origConn?.apply(this, args);
                growNodeToFit(this);
                if (!isConfiguring) scheduleSync(this.graph);
                return res;
            };
        }

        if (node.comfyClass === NODE_UNBUNDLER) {
            node.description = DESCRIPTIONS[NODE_UNBUNDLER];
            node.properties = node.properties || {};
            if (typeof node.properties.hideUnusedOutputs !== "boolean") {
                node.properties.hideUnusedOutputs = false;
            }
            if (isPasting() && node.inputs?.[0]?.link == null) {
                node._bundleJustPasted = true;
            }

            node.outputs = [
                {
                    name: "BUNDLE",
                    label: "BUNDLE",
                    type: "BUNDLE",
                    links: [],
                    _bundleItemIndex: -1,
                    color_on: BUNDLE_COLOR,
                    color_off: BUNDLE_COLOR,
                },
            ];
            if (node.inputs?.[0]) applyBundleStyle(node.inputs[0]);
            attachUnbundlerHooks(node);
            syncActiveIndicesWidget(node, null);
        }
    },

    async afterConfigureGraph() {
        isConfiguring = true;
        settleUntil = performance.now() + 300;
        clearTimeout(configSettleTimer);
        installCanvasHooks();

        try {
            syncAll(app.canvas?.graph || app.graph);
        } finally {
            configSettleTimer = setTimeout(() => {
                isConfiguring = false;
                syncAll(app.canvas?.graph || app.graph);
            }, 150);
        }
    },
});