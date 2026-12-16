import { useEffect, useRef } from "react";
import { t } from "../i18n";
import IconSearch from "~icons/codicon/search";
import IconClose from "~icons/codicon/close";
import "./SearchBox.css";

export interface SearchBoxProps {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
}

/**
 * 面板顶部搜索框：Esc 清空/失焦、清除按钮、Ctrl/Cmd+F 聚焦。
 * 状态由调用方持有（受控组件）。
 */
export function SearchBox({ value, onChange, placeholder }: SearchBoxProps) {
  const inputRef = useRef<HTMLInputElement>(null);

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
  }, []);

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
