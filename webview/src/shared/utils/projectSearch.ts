/**
 * 项目名称搜索：大小写不敏感的子序列模糊匹配。
 * - 查询按空白拆分为多个 token，token 间 AND
 * - 单个 token 优先连续子串匹配，失败再退回按序子序列匹配
 * - 返回匹配字符下标（用于高亮）与匹配得分（用于按匹配度排序）
 */

export interface ProjectNameMatch {
  score: number;
  indices: number[];
}

export function parseSearchQuery(query: string): string[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return [];
  return trimmed.split(/\s+/).filter((token) => token.length > 0);
}

/** 词首 / 空格、分隔符后 / camelCase 边界。 */
function isWordBoundary(text: string, index: number): boolean {
  if (index === 0) return true;
  const prev = text[index - 1];
  const cur = text[index];
  if (/[\s\-_./\\:]/.test(prev)) return true;
  return prev !== prev.toUpperCase() && cur !== cur.toLowerCase();
}

function matchSubsequence(text: string, token: string): ProjectNameMatch | null {
  const indices: number[] = [];
  let score = 0;
  let searchFrom = 0;
  let lastMatched = -2;
  for (let qi = 0; qi < token.length; qi++) {
    const target = token[qi];
    let found = -1;
    for (let ti = searchFrom; ti < text.length; ti++) {
      if (text[ti].toLowerCase() === target) {
        found = ti;
        break;
      }
    }
    if (found === -1) return null;
    indices.push(found);
    score += 1;
    if (found === lastMatched + 1) score += 3;
    if (isWordBoundary(text, found)) score += 2;
    if (found === 0) score += 2;
    lastMatched = found;
    searchFrom = found + 1;
  }
  return { score, indices };
}

function matchToken(text: string, token: string): ProjectNameMatch | null {
  const lowerText = text.toLowerCase();
  if (lowerText.length === text.length) {
    const index = lowerText.indexOf(token);
    if (index !== -1) {
      const indices: number[] = [];
      for (let i = index; i < index + token.length; i++) indices.push(i);
      let score = token.length * 4;
      if (index === 0) score += 12;
      if (isWordBoundary(text, index)) score += 6;
      return { score, indices };
    }
  }
  return matchSubsequence(text, token);
}

export function matchProjectName(
  name: string,
  tokens: readonly string[],
): ProjectNameMatch | null {
  if (tokens.length === 0) return { score: 0, indices: [] };
  const matched = new Set<number>();
  let score = 0;
  for (const token of tokens) {
    const result = matchToken(name, token);
    if (!result) return null;
    score += result.score;
    for (const index of result.indices) matched.add(index);
  }
  return { score, indices: [...matched].sort((a, b) => a - b) };
}

export interface SearchResult<T> {
  item: T;
  score: number;
  indices: number[];
}

/** 按名称过滤并按匹配度降序排序（同分保持原顺序）；空查询返回原顺序全量。 */
export function searchByName<T>(
  items: readonly T[],
  getName: (item: T) => string,
  query: string,
): SearchResult<T>[] {
  const tokens = parseSearchQuery(query);
  if (tokens.length === 0) {
    return items.map((item) => ({ item, score: 0, indices: [] }));
  }
  const matched: { result: SearchResult<T>; order: number }[] = [];
  items.forEach((item, order) => {
    const match = matchProjectName(getName(item), tokens);
    if (match) {
      matched.push({
        result: { item, score: match.score, indices: match.indices },
        order,
      });
    }
  });
  matched.sort((a, b) => b.result.score - a.result.score || a.order - b.order);
  return matched.map((entry) => entry.result);
}
