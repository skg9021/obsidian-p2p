import { setIcon } from "obsidian";
import type { Action } from "svelte/action";

interface IconOptions {
  iconId: string;
  size?: number;
}

/**
 * A Svelte Action that injects an Obsidian native Lucide icon with optional sizing.
 * @param node The HTML element attached to the action
 * @param options Either the iconId string or an options object { iconId, size }
 */
export const obsidianIcon: Action<HTMLElement, string | IconOptions> = (node, options) => {
  const applyIcon = (opt: string | IconOptions) => {
    const iconId = typeof opt === "string" ? opt : opt.iconId;
    const size = typeof opt === "string" ? null : opt.size;

    node.innerHTML = "";
    setIcon(node, iconId);

    if (size) {
      const svg = node.querySelector("svg");
      if (svg) {
        svg.setAttribute("width", size.toString());
        svg.setAttribute("height", size.toString());
      }
    }
  };

  applyIcon(options);

  return {
    update(newOptions: string | IconOptions) {
      applyIcon(newOptions);
    }
  };
};