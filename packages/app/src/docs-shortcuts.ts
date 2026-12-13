import { useEffect, useState } from "react";
import { isApplePlatform } from "./comment-shortcuts";
import type { DocumentInteractionMode } from "./PageCard";

function usable(event: KeyboardEvent) {
  return (
    !event.defaultPrevented &&
    !event.isComposing &&
    !event.getModifierState("AltGraph") &&
    !(
      event.target instanceof Element &&
      event.target.closest(
        "input,textarea,select,[role=dialog],[role=alertdialog],[role=listbox],[role=menu]",
      )
    )
  );
}

function navigationKey(event: KeyboardEvent) {
  const apple = isApplePlatform();
  if (
    !usable(event) ||
    event.shiftKey ||
    !event.ctrlKey ||
    event.metaKey !== apple ||
    event.altKey === apple
  )
    return null;
  return event.code.replace(/^(Key|Digit)/, "").toLowerCase();
}

function isPrefix(key: string | null) {
  return key === "n" || key === "p" || key === "e" || key === "o";
}

// Google Docs uses two letters while the navigation modifiers stay down.
// Pressing a modifier again starts a new sequence.
export function createNavigationMatcher() {
  let pending: "n" | "p" | "e" | "o" | null = null;
  return (event: KeyboardEvent) => {
    const key = navigationKey(event);
    const prefix = pending;
    pending = null;
    if (!key || event.repeat) return null;
    if (prefix) return { prefix, key };
    if (isPrefix(key)) pending = key;
    return null;
  };
}

function workspaceShortcut(event: KeyboardEvent) {
  const apple = isApplePlatform();
  if (
    !usable(event) ||
    !event.altKey ||
    !event.shiftKey ||
    event.metaKey !== apple ||
    event.ctrlKey === apple
  )
    return null;
  switch (event.code) {
    case "KeyH":
      return "history";
    case "KeyZ":
      return "editing";
    case "KeyX":
      return "suggesting";
    case "KeyC":
      return "viewing";
    default:
      return null;
  }
}

export function isSaveShortcut(event: KeyboardEvent) {
  return (
    !event.isComposing &&
    !event.altKey &&
    !event.shiftKey &&
    event.ctrlKey !== event.metaKey &&
    event.key.toLowerCase() === "s"
  );
}

type Actions = {
  history?: () => void;
  mode?: (mode: DocumentInteractionMode) => void;
  navigate?: (direction: -1 | 1) => void;
  review?: () => void;
};

export function useDocsShortcuts({ mode, navigate, review, history }: Actions) {
  const [match] = useState(createNavigationMatcher);
  useEffect(() => {
    if (!mode && !navigate && !review && !history) return;
    function handle(event: KeyboardEvent) {
      const sequence = match(event);
      const nextMode = workspaceShortcut(event);
      if (nextMode === "history") {
        if (history) {
          event.preventDefault();
          history();
        }
        return;
      }
      if (mode && nextMode) {
        event.preventDefault();
        if (!event.repeat) mode(nextMode);
        return;
      }
      if (sequence?.prefix === "o" && sequence.key === "u" && review) {
        event.preventDefault();
        review();
        return;
      }
      const key = navigationKey(event);
      if (
        sequence &&
        (sequence.key === "u" || sequence.key === "r") &&
        (sequence.prefix === "n" || sequence.prefix === "p")
      ) {
        // The second letter R must never fall through to Reject.
        if (navigate) {
          event.preventDefault();
          navigate(sequence.prefix === "n" ? 1 : -1);
        }
      } else if (
        navigate &&
        !isApplePlatform() &&
        !sequence &&
        (key === "j" || key === "k")
      ) {
        event.preventDefault();
        navigate(key === "k" ? 1 : -1);
      }
    }
    function reservePrefix(event: KeyboardEvent) {
      if (isPrefix(navigationKey(event))) event.preventDefault();
    }
    window.addEventListener("keydown", handle, true);
    window.addEventListener("keydown", reservePrefix);
    return () => {
      window.removeEventListener("keydown", handle, true);
      window.removeEventListener("keydown", reservePrefix);
    };
  }, [match, mode, navigate, review, history]);
}
