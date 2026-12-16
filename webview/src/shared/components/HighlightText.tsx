import type { ReactNode } from "react";
import "./HighlightText.css";

/**
 * 渲染文字并在指定字符下标处高亮（相邻命中合并为一个 mark）。
 * indices 来自项目名模糊匹配结果。
 */
export function HighlightText({
  text,
  indices,
}: {
  text: string;
  indices?: readonly number[];
}) {
  if (!indices || indices.length === 0) return <>{text}</>;
  const matched = new Set(indices);
  const parts: ReactNode[] = [];
  let chunkStart = 0;
  let inMatch = false;
  for (let i = 0; i <= text.length; i++) {
    const isMatch = i < text.length && matched.has(i);
    if (i === text.length || isMatch !== inMatch) {
      if (inMatch) {
        parts.push(
          <mark key={chunkStart} className="search-highlight">
            {text.slice(chunkStart, i)}
          </mark>,
        );
      } else if (i > chunkStart) {
        parts.push(text.slice(chunkStart, i));
      }
      chunkStart = i;
      inMatch = isMatch;
    }
  }
  return <>{parts}</>;
}
