import { useEffect, useRef } from "react";
import type { RefObject } from "react";
import { t } from "../i18n";
import { isAlternateOpenModifier, isImeComposing } from "../utils/keyboard";
import IconSearch from "~icons/codicon/search";
import IconClose from "~icons/codicon/close";
import "./SearchBox.css";

export interface SearchBoxProps {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  /** 搜索框按 Enter：alternate=true 表示 Shift/Ctrl/Cmd + Enter（备用打开方式）。 */
  onEnter?: (alternate: boolean) => void;
  /** 搜索框按 ArrowDown（由调用方决定是否进入列表并聚焦）。 */
  onArrowDown?: () => void;
  /** 搜索框按 PageDown：向下翻页并移动焦点项。 */
  onPageDown?: () => void;
  /** 搜索框按 PageUp：向上翻页并移动焦点项。 */
  onPageUp?: () => void;
  /** 输入框 ref（供列表第一行 ArrowUp 返回聚焦搜索框）。 */
  inputRef?: RefObject<HTMLInputElement | null>;
}

/**
 * 面板顶部搜索框：Esc 清空/失焦、清除按钮、Ctrl/Cmd+F 聚焦，
 * 可选 Enter / ArrowDown 交给调用方处理（搜索唯一结果快捷打开、进入列表）。
 * 状态由调用方持有（受控组件）。
 */
export function SearchBox({
  value,
  onChange,
  placeholder,
  onEnter,
  onArrowDown,
  onPageDown,
  onPageUp,
  inputRef: externalRef,
}: SearchBoxProps) {
  const localRef = useRef<HTMLInputElement>(null);
  const inputRef = externalRef ?? localRef;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
        const input = inputRef.current;
        if (!input) return;
        e.preventDefault();
        input.focus();
        input.select();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [inputRef]);

  return (
    <div className="panel-search-bar">
      <div className="panel-search-box">
        <span className="panel-search-icon">
          <IconSearch width={13} height={13} />
        </span>
        <input
          ref={inputRef}
          type="text"
          className="panel-search-input"
          value={value}
          placeholder={placeholder}
          spellCheck={false}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              if (value) onChange("");
              else e.currentTarget.blur();
              return;
            }
            if (isImeComposing(e)) return;
            if (e.key === "Enter") {
              if (!onEnter) return;
              e.preventDefault();
              if (e.repeat) return;
              onEnter(isAlternateOpenModifier(e));
              return;
            }
            if (e.key === "ArrowDown") {
              if (!onArrowDown) return;
              e.preventDefault();
              onArrowDown();
              return;
            }
            if (e.key === "PageDown") {
              if (!onPageDown) return;
              e.preventDefault();
              onPageDown();
              return;
            }
            if (e.key === "PageUp") {
              if (!onPageUp) return;
              e.preventDefault();
              onPageUp();
            }
          }}
        />
        {value.length > 0 && (
          <button
            type="button"
            className="panel-search-clear"
            title={t("Clear search")}
            aria-label={t("Clear search")}
            onClick={() => onChange("")}
          >
            <IconClose width={12} height={12} />
          </button>
        )}
      </div>
    </div>
  );
}
