import json

MAX_SLOTS = 64


class AnyType(str):
    """Wildcard type compatible with any ComfyUI socket type."""

    def __ne__(self, __value: object) -> bool:
        return False


ANY = AnyType("*")


def _normalize_label(raw_name, fallback, uppercase=False):
    text = str(raw_name).strip() if raw_name is not None else ""
    base = text if text else fallback
    cleaned = "_".join(base.split())
    return cleaned.upper() if uppercase else cleaned.lower()


def _is_bundle_value(val):
    return (
        isinstance(val, dict)
        and val.get("type") == "BUNDLE_DATA"
        and isinstance(val.get("items"), list)
    )


def _make_item(name, value, is_bundle=None):
    return {
        "name": name,
        "value": value,
        "is_bundle": _is_bundle_value(value) if is_bundle is None else bool(is_bundle),
    }


def _extract_bundle_items(bundle, meta_map=None):
    meta = meta_map if isinstance(meta_map, dict) else {}

    if _is_bundle_value(bundle):
        items = []
        for idx, entry in enumerate(bundle["items"]):
            default_name = meta.get(f"input_{idx + 1}") or f"wire_{idx + 1}"
            if isinstance(entry, dict) and "value" in entry:
                raw_name = entry.get("name") or default_name
                items.append(
                    _make_item(
                        _normalize_label(raw_name, f"WIRE_{idx + 1}", uppercase=True),
                        entry["value"],
                        entry.get("is_bundle"),
                    )
                )
            else:
                items.append(
                    _make_item(
                        _normalize_label(default_name, f"WIRE_{idx + 1}", uppercase=True),
                        entry,
                    )
                )
        return items

    if isinstance(bundle, dict) and isinstance(bundle.get("slots"), list):
        return [
            _make_item(
                _normalize_label(
                    meta.get(f"input_{i + 1}") or f"wire_{i + 1}",
                    f"WIRE_{i + 1}",
                    uppercase=True,
                ),
                val,
            )
            for i, val in enumerate(bundle["slots"])
        ]

    if isinstance(bundle, (list, tuple)):
        return [
            _make_item(
                _normalize_label(f"wire_{i + 1}", f"WIRE_{i + 1}", uppercase=True),
                val,
            )
            for i, val in enumerate(bundle)
        ]

    return []


def _parse_active_indices(raw_indices, max_len):
    if not isinstance(raw_indices, str) or not raw_indices.strip():
        return None
    try:
        parsed = json.loads(raw_indices)
    except Exception:
        return None
    if not isinstance(parsed, list):
        return None
    indices = []
    for item in parsed:
        if isinstance(item, int) and not isinstance(item, bool) and 0 <= item < max_len:
            indices.append(item)
    return indices


class BundleWires:
    """Collects multiple inputs of any type into a single BUNDLE wire."""

    DESCRIPTION = (
        "Collects multiple inputs of any type into a single white BUNDLE wire. "
        "Dynamically expands as inputs are connected, up to 64 inputs."
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {},
            "optional": {f"input_{i}": (ANY,) for i in range(1, MAX_SLOTS + 1)},
            "hidden": {
                "wire_meta": "STRING",
            },
        }

    @classmethod
    def VALIDATE_INPUTS(cls, **kwargs):
        return True

    RETURN_TYPES = ("BUNDLE",)
    RETURN_NAMES = ("BUNDLE",)
    FUNCTION = "bundle"
    CATEGORY = "utils/bundle"

    def bundle(self, wire_meta=None, **kwargs):
        meta_map = {}
        if isinstance(wire_meta, str) and wire_meta.strip():
            try:
                parsed = json.loads(wire_meta)
                if isinstance(parsed, dict):
                    meta_map = parsed
            except Exception:
                meta_map = {}

        items = []
        for i in range(1, MAX_SLOTS + 1):
            key = f"input_{i}"
            if key in kwargs:
                val = kwargs[key]
                raw_name = meta_map.get(key) or key
                items.append({
                    "name": _normalize_label(raw_name, f"wire_{i}", uppercase=False),
                    "is_bundle": _is_bundle_value(val),
                    "value": val,
                })

        return (
            {
                "type": "BUNDLE_DATA",
                "version": 3,
                "items": items,
            },
        )


class UnbundleWires:
    """Unpacks a BUNDLE wire into individual outputs with a BUNDLE pass-through slot."""

    DESCRIPTION = (
        "Unpacks a BUNDLE wire back into individual outputs alongside a BUNDLE pass-through output."
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "bundle": ("BUNDLE",),
            },
            "optional": {
                "active_item_indices": ("STRING", {"default": ""}),
            },
        }

    RETURN_TYPES = tuple(ANY for _ in range(MAX_SLOTS + 1))
    RETURN_NAMES = tuple(f"OUTPUT_{i}" for i in range(1, MAX_SLOTS + 2))
    FUNCTION = "unbundle"
    CATEGORY = "utils/bundle"

    def unbundle(self, bundle, active_item_indices=""):
        items = _extract_bundle_items(bundle)
        pass_through_val = (
            bundle
            if isinstance(bundle, dict)
            else {"type": "BUNDLE_DATA", "version": 3, "items": []}
        )
        outputs = [pass_through_val]

        selected = _parse_active_indices(active_item_indices, len(items))
        if selected is not None:
            for item_idx in selected:
                if len(outputs) >= MAX_SLOTS + 1:
                    break
                outputs.append(items[item_idx]["value"])
        else:
            for item in items[:MAX_SLOTS]:
                if len(outputs) >= MAX_SLOTS + 1:
                    break
                outputs.append(item["value"])

        outputs.extend([None] * (MAX_SLOTS + 1 - len(outputs)))
        return tuple(outputs[: MAX_SLOTS + 1])


NODE_CLASS_MAPPINGS = {
    "BundleWires": BundleWires,
    "UnbundleWires": UnbundleWires,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "BundleWires": "Bundle Wires",
    "UnbundleWires": "Unbundle Wires",
}