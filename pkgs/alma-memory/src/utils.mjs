/**
 * Zero-dependency utility helpers: atomic writes, PID locks, ISO timestamps,
 * key normalization, and CJK-aware FTS5 text segmentation.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { MemoryError, MemoryValidationError } from "./errors.mjs";

export const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
export const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

const CJK_CHAR_RE = /([\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF])/g;
const CJK_RUN_RE = /[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]+/g;
const LATIN_TOKEN_RE = /(?:~\/|\.{1,2}\/|\/)?[a-z0-9][a-z0-9._:/+-]*/gi;
const WORD_CHAR_RE = /[\p{L}\p{N}]/u;
const PURE_SHORT_OR_REPEATED_DIGITS_RE = /^(?:\d{1,3}|(\d)\1+|1234?5?6?)$/;
const ISO_DATE_IN_QUERY_RE = /\b\d{4}-\d{2}-\d{2}\b/;

const GENERIC_PATH_SEGMENTS = new Set([
  "src",
  "pkgs",
  "pkg",
  "lib",
  "bin",
  "test",
  "tests",
  "home",
  "users",
  "user",
  "workspace",
  "config",
  "local",
  "state",
  "share",
  "var",
  "tmp",
  "etc",
  "opt",
  "usr",
  "mjs",
  "cjs",
  "js",
  "ts",
  "tsx",
  "jsx",
  "json",
  "md",
  "nix",
  "txt",
  "yml",
  "yaml",
  "toml",
  "sh",
  "default",
  "index",
  "main",
  "mod",
  "init",
]);

export const QUERY_STOPWORDS = new Set([
  // English conversational, chitchat & function words
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "what",
  "when",
  "where",
  "which",
  "about",
  "into",
  "have",
  "has",
  "had",
  "were",
  "been",
  "are",
  "was",
  "not",
  "but",
  "can",
  "could",
  "would",
  "should",
  "will",
  "how",
  "why",
  "who",
  "did",
  "does",
  "do",
  "you",
  "your",
  "yours",
  "our",
  "ours",
  "my",
  "me",
  "we",
  "they",
  "them",
  "their",
  "please",
  "pls",
  "plz",
  "help",
  "remember",
  "recall",
  "know",
  "tell",
  "check",
  "look",
  "find",
  "show",
  "just",
  "also",
  "very",
  "really",
  "some",
  "any",
  "all",
  "more",
  "last",
  "previous",
  "before",
  "earlier",
  "discussed",
  "talked",
  "said",
  "thanks",
  "thank",
  "thx",
  "ty",
  "tysm",
  "cheers",
  "appreciated",
  "welcome",
  "hello",
  "hi",
  "hey",
  "yo",
  "sup",
  "hiya",
  "howdy",
  "morning",
  "afternoon",
  "evening",
  "night",
  "gn",
  "gm",
  "gnite",
  "bye",
  "byebye",
  "goodbye",
  "cya",
  "later",
  "ttyl",
  "ok",
  "okay",
  "okey",
  "okie",
  "kk",
  "yes",
  "yeah",
  "yep",
  "yup",
  "ya",
  "ye",
  "no",
  "nope",
  "nah",
  "sure",
  "fine",
  "alright",
  "got",
  "gotcha",
  "roger",
  "copy",
  "ack",
  "done",
  "good",
  "great",
  "nice",
  "cool",
  "awesome",
  "sweet",
  "neat",
  "right",
  "true",
  "agree",
  "agreed",
  "sounds",
  "makes",
  "sense",
  "see",
  "lol",
  "lmao",
  "lmfao",
  "rofl",
  "haha",
  "hahaha",
  "hehe",
  "hihi",
  "hoho",
  "wow",
  "omg",
  "wtf",
  "bruh",
  "meh",
  "hmm",
  "umm",
  "uh",
  "ah",
  "oh",
  "oops",
  "yay",
  "woah",
  "whoa",
  "rip",
  "gg",
  "wp",
  "gl",
  "hf",
  "np",
  "yw",
  "nvm",
  "idc",
  "idk",
  "brb",
  "afk",
  "btw",
  "nb",
  "xd",
  "orz",
  "qwq",
  "awa",
  "owo",
  "tql",
  "yyds",
  "continue",
  "ahead",
  "proceed",
  "next",
  "wait",
  "hold",
  "stop",
  "cancel",
  "test",
  "ping",
  "today",
  "yesterday",
  "tomorrow",
  "now",
  "here",
  "there",
  "something",
  "anything",
  "nothing",
  "thing",
  "things",
  "stuff",
  // Chinese conversational, chitchat & function words
  "的",
  "了",
  "在",
  "是",
  "我",
  "有",
  "和",
  "就",
  "不",
  "人",
  "都",
  "一",
  "一个",
  "上",
  "下",
  "也",
  "很",
  "到",
  "说",
  "要",
  "去",
  "来",
  "你",
  "您",
  "你们",
  "我们",
  "他们",
  "它",
  "会",
  "着",
  "没有",
  "没",
  "看",
  "看看",
  "看一下",
  "好",
  "好的",
  "好嘞",
  "好哒",
  "好滴",
  "好吧",
  "好了",
  "好啦",
  "好耶",
  "好家伙",
  "挺好",
  "挺好的",
  "太好了",
  "不错",
  "真棒",
  "还行",
  "还好",
  "还可以",
  "一般",
  "行",
  "行的",
  "行吧",
  "行不行",
  "自己",
  "这",
  "这个",
  "这些",
  "这样",
  "就这样",
  "就这样吧",
  "先这样",
  "先这样吧",
  "就这",
  "那",
  "那个",
  "那些",
  "这里",
  "那里",
  "吗",
  "呢",
  "啊",
  "吧",
  "呀",
  "哦",
  "哦哦",
  "嗯",
  "嗯嗯",
  "呃",
  "额",
  "哇",
  "嗷",
  "呜",
  "诶",
  "哎",
  "唉",
  "咦",
  "噢",
  "喔",
  "啦",
  "嘛",
  "咧",
  "咯",
  "呗",
  "哟",
  "哈",
  "哈哈",
  "哈哈哈",
  "哈哈哈哈",
  "呵",
  "呵呵",
  "嘿",
  "嘿嘿",
  "嘻",
  "嘻嘻",
  "噗",
  "草",
  "笑死",
  "太草了",
  "牛逼",
  "牛的",
  "厉害",
  "帮",
  "帮我",
  "帮忙",
  "请",
  "请问",
  "一下",
  "一下子",
  "一点",
  "一些",
  "之前",
  "以前",
  "刚才",
  "上次",
  "最近",
  "今天",
  "昨天",
  "明天",
  "现在",
  "目前",
  "已经",
  "开始",
  "记得",
  "关于",
  "怎么",
  "怎么样",
  "怎么回事",
  "什么",
  "什么意思",
  "意思",
  "为什么",
  "可以",
  "可以的",
  "可以吗",
  "能否",
  "能不能",
  "有没有",
  "是否",
  "是不是",
  "对不对",
  "真的",
  "真的吗",
  "是吗",
  "然后呢",
  "还有吗",
  "没了吗",
  "顺便",
  "以及",
  "还是",
  "或者",
  "但是",
  "然后",
  "因为",
  "所以",
  "如果",
  "其实",
  "好像",
  "感觉",
  "觉得",
  "应该",
  "时候",
  "东西",
  "问题",
  "地方",
  "情况",
  "发现",
  "需要",
  "使用",
  "遇到",
  "你好",
  "您好",
  "嗨",
  "哈喽",
  "哈啰",
  "在吗",
  "在不在",
  "早",
  "早安",
  "早上好",
  "上午好",
  "中午好",
  "午安",
  "下午好",
  "晚上好",
  "晚安",
  "拜拜",
  "再见",
  "回见",
  "下次见",
  "我先睡了",
  "去睡了",
  "睡了",
  "睡觉了",
  "醒了",
  "起床了",
  "回来啦",
  "回来了",
  "我回来了",
  "谢谢",
  "感谢",
  "多谢",
  "辛苦",
  "辛苦了",
  "不客气",
  "客气了",
  "没事",
  "没关系",
  "没问题",
  "没毛病",
  "收到",
  "了解",
  "明白",
  "知道",
  "知道了",
  "懂了",
  "是的",
  "对",
  "对的",
  "对对对",
  "没错",
  "确实",
  "有道理",
  "算了",
  "不用",
  "不用了",
  "不要",
  "不是",
  "别",
  "停",
  "暂停",
  "继续",
  "再来",
  "试试",
  "试一下",
  "再试试",
  "再试一下",
  "等等",
  "稍等",
  "等一下",
  "慢点",
  "快点",
  "随便",
  "随便吧",
  "都行",
  "都可以",
  "都可以吧",
  "搞定",
  "完成了",
  "去吧",
  "来吧",
  "走吧",
  "走起",
  "冲",
  "加油",
  "来着",
  "讨论",
  "聊过",
  "说过",
  "提到",
  "改一下",
  "查一下",
  "找一下",
  "干了啥",
  "做了什么",
]);

const CHITCHAT_EXACT_PHRASES = new Set([
  "ok",
  "okay",
  "okey",
  "okie",
  "k",
  "kk",
  "yes",
  "yeah",
  "yep",
  "yup",
  "ya",
  "ye",
  "no",
  "nope",
  "nah",
  "hi",
  "hey",
  "hello",
  "yo",
  "sup",
  "good morning",
  "good afternoon",
  "good evening",
  "good night",
  "morning",
  "night",
  "bye",
  "byebye",
  "goodbye",
  "see you",
  "see ya",
  "cya",
  "thanks",
  "thank you",
  "thank u",
  "thx",
  "ty",
  "tysm",
  "no problem",
  "no worries",
  "never mind",
  "got it",
  "gotcha",
  "sounds good",
  "makes sense",
  "i see",
  "sure",
  "fine",
  "alright",
  "cool",
  "nice",
  "great",
  "awesome",
  "done",
  "roger",
  "copy",
  "ack",
  "continue",
  "go ahead",
  "proceed",
  "next",
  "wait",
  "hold on",
  "stop",
  "cancel",
  "test",
  "ping",
  "lol",
  "lmao",
  "rofl",
  "haha",
  "hehe",
  "wow",
  "omg",
  "hmm",
  "umm",
  "oops",
  "yay",
  "gg",
  "np",
  "nvm",
  "idk",
  "brb",
  "好的",
  "好嘞",
  "好哒",
  "好滴",
  "好吧",
  "好了",
  "好啦",
  "好耶",
  "行",
  "行的",
  "行吧",
  "可以",
  "可以的",
  "没问题",
  "没毛病",
  "收到",
  "了解",
  "明白",
  "知道了",
  "懂了",
  "是的",
  "对",
  "对的",
  "对对对",
  "没错",
  "确实",
  "有道理",
  "辛苦了",
  "辛苦",
  "算了",
  "不用了",
  "不用",
  "没事",
  "没关系",
  "不客气",
  "继续",
  "再来",
  "看看",
  "试试",
  "等等",
  "稍等",
  "等一下",
  "随便",
  "随便吧",
  "都行",
  "都可以",
  "就这样",
  "就这样吧",
  "先这样",
  "先这样吧",
  "搞定",
  "完成了",
  "去吧",
  "来吧",
  "走吧",
  "走起",
  "冲",
  "加油",
  "太好了",
  "真棒",
  "不错",
  "挺好",
  "挺好的",
  "还行",
  "还好",
  "还可以",
  "你好",
  "您好",
  "嗨",
  "哈喽",
  "在吗",
  "在不在",
  "早",
  "早安",
  "早上好",
  "上午好",
  "中午好",
  "午安",
  "下午好",
  "晚上好",
  "晚安",
  "拜拜",
  "再见",
  "我先睡了",
  "去睡了",
  "睡了",
  "睡觉了",
  "醒了",
  "起床了",
  "回来啦",
  "回来了",
  "我回来了",
  "谢谢",
  "感谢",
  "多谢",
  "哈哈",
  "呵呵",
  "嘿嘿",
  "嘻嘻",
  "嗯",
  "嗯嗯",
  "哦",
  "哦哦",
  "笑死",
  "牛逼",
  "厉害",
  "好家伙",
  "真的吗",
  "是吗",
  "然后呢",
  "什么意思",
  "怎么样",
  "怎么回事",
  "你觉得呢",
]);

const CJK_FILLER_SPLIT_RE =
  /(再试一下|先这样吧|就这样吧|怎么样|怎么回事|什么意思|帮我看一下|帮我看看|帮我查一下|查一下|找一下|改一下|看一下|试一下|等一下|一下子|我先睡了|我回来了|早上好|上午好|中午好|下午好|晚上好|不客气|没关系|没问题|没毛病|还可以|挺好的|太好了|知道了|辛苦了|不用了|先这样|就这样|在不在|能不能|有没有|行不行|是不是|对不对|真的吗|还有吗|没了吗|然后呢|再试试|好家伙|都可以|随便吧|对对对|讨论过|帮我|帮忙|请问|一下|一点|一些|之前|以前|上次|刚才|最近|今天|昨天|明天|现在|目前|已经|开始|记得|我们|你们|他们|关于|怎么|什么|为什么|能否|可以|顺便|以及|还是|或者|但是|然后|因为|所以|如果|其实|好像|感觉|觉得|应该|时候|东西|问题|地方|情况|发现|需要|使用|遇到|你好|您好|哈喽|哈啰|在吗|早安|午安|晚安|拜拜|再见|谢谢|感谢|多谢|辛苦|没事|收到|了解|明白|知道|懂了|是的|对的|没错|确实|算了|不用|不要|不是|继续|再来|看看|试试|等等|稍等|随便|都行|搞定|好了|好啦|好嘞|好哒|好滴|好吧|好的|行吧|行的|不错|真棒|还行|还好|笑死|牛逼|厉害|加油|来着|这个|那个|这些|那些|这样|这里|那里|没有|聊过|说过|提到|的是|了的|过的|哈哈|呵呵|嘿嘿|嘻嘻|嗯嗯|哦哦|[的了在是我有和就不人都也很到说要去你会着吗呢啊吧呀哦嗯啦嘛咧咯呗哟噢喔哈呵嘿嘻哇嗷呜诶哎唉咦])/g;

const SYSTEM_BOILERPLATE_PREFIXES = [
  "Read HEARTBEAT.md if it exists",
  "Check in on the user the way a close friend",
  "System: You are writing a context checkpoint:",
];

const EXACT_NOISE_TEXTS = new Set(["", "HEARTBEAT_OK", "NO_REPLY", "(no output)"]);

const INLINE_SYSTEM_TAG_PATTERNS = [
  /<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi,
  /<system-reminder\b[^>]*>[\s\S]*$/gi,
  /<environment_context\b[^>]*>[\s\S]*?<\/environment_context>/gi,
  /<user_rules\b[^>]*>[\s\S]*?<\/user_rules>/gi,
  /<skills\b[^>]*>[\s\S]*?<\/skills>/gi,
  /<alma-context\b[^>]*>[\s\S]*?<\/alma-context>/gi,
  /<alma_notification\b[^>]*>[\s\S]*?<\/alma_notification>/gi,
  /<reminder\b[^>]*>\s*Authoritative Local DateTime:[\s\S]*?<\/reminder>/gi,
  /<reminder\b[^>]*>\s*Authoritative Local DateTime:[\s\S]*$/gi,
  /^TRAVEL SUGGESTION:.*$/gm,
];

const CONTEXT_SHELL_MARKER_RE =
  /<reminder>\s*Authoritative Local DateTime:|Authoritative Local DateTime:|EMOTION SYSTEM\b|FATIGUE SYSTEM\b|SELFIE ALBUM\b|FILE-BASED MEMORY\b|THREAD ID\s*[-—:]\s*Your current thread ID|ACTIVE TASKS\b|TODAY'S TIME-CLUE REFERENCES\b/;

const SENT_AT_TAG_RE = /\[Message sent-at:[^\]]+\][ \t]*\r?\n?/gi;
const TRUNCATED_SENT_AT_RE = /\[Message sent-at:[^\]]*$/gi;
const RESPONSE_GUIDELINES_RE = /(?:\r?\n)*## Response Guidelines\r?\n- Be clear[\s\S]*$/i;
const PURE_SYSTEM_NUDGE_RE = /^\[System:\s+Your last message told the user[\s\S]*\]$/i;

function findClosingContextBracket(text, { respectQuotes = true } = {}) {
  let depth = 0;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (respectQuotes && inDouble) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (respectQuotes && ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function stripLeadingAlmaContextShell(text) {
  let trimmed = text.trimStart();
  // Strip leading context-window truncation notice if it precedes `[Context: ...]`.
  trimmed = trimmed.replace(
    /^\[The \d+ earliest messages of this conversation were left out to fit the context window\.\]\s*/i,
    "",
  );
  if (!trimmed.startsWith("[Context:")) {
    return trimmed;
  }
  if (!CONTEXT_SHELL_MARKER_RE.test(trimmed)) {
    return trimmed;
  }

  let closeIdx = findClosingContextBracket(trimmed, { respectQuotes: true });
  if (closeIdx < 0) {
    closeIdx = findClosingContextBracket(trimmed, { respectQuotes: false });
  }
  if (closeIdx >= 0) {
    return trimmed.slice(closeIdx + 1).trimStart();
  }

  // Truncated `[Context: ...` (e.g. 10k Obelisk cap): salvage anything from `[Message sent-at:` onwards,
  // otherwise the entire payload is truncated system header with zero user dialogue.
  const sentIdx = trimmed.search(/\[Message sent-at:/i);
  if (sentIdx >= 0) {
    return trimmed.slice(sentIdx).trimStart();
  }
  return "";
}

function stripLeadingSystemPreambleBlocks(input) {
  let text = input.trimStart();
  for (let guard = 0; guard < 16; guard += 1) {
    const before = text;

    // 1. Alma auto-injected Relevant Memories block
    if (/^## Relevant Memories\b/i.test(text)) {
      const nextMarkerIdx = text.search(
        /\[(?:Message sent-at:|Background run rules|How to talk here|Main conversation)\b/i,
      );
      if (nextMarkerIdx >= 0) {
        text = text.slice(nextMarkerIdx).trimStart();
      } else {
        const noteMatch =
          /(?:^|\n)NOTE:\s*This is only the small subset of memories[^\n]*(?:\r?\n|$)/.exec(text);
        if (noteMatch) {
          text = text.slice(noteMatch.index + noteMatch[0].length).trimStart();
        } else {
          const useMatch =
            /(?:^|\n)Use these memories to provide more personalized[^\n]*(?:\r?\n|$)/.exec(text);
          if (useMatch) {
            text = text.slice(useMatch.index + useMatch[0].length).trimStart();
          } else {
            return "";
          }
        }
      }
    }

    // 2. Bracketed Alma instruction blocks: [Background run rules ...], [How to talk here], [Main conversation]
    if (/^\[(?:Background run rules|How to talk here|Main conversation)\b[^\]]*\]/i.test(text)) {
      const m =
        /^\[(?:Background run rules|How to talk here|Main conversation)\b[^\]]*\][^\n]*(?:\r?\n(?:[-*•]|[ \t]+\S)[^\n]*)*(?:\r?\n)*/i.exec(
          text,
        );
      if (m) {
        text = text.slice(m[0].length).trimStart();
      }
    }

    // 3. Standalone Authoritative Local DateTime / TODAY'S TIME-CLUE REFERENCES / ACTIVE TASKS /
    //    EMOTION SYSTEM / FATIGUE SYSTEM / SELFIE ALBUM / THREAD ID / FILE-BASED MEMORY blocks
    const standalonePatterns = [
      /^Authoritative Local DateTime:[^\n]*(?:\r?\n)*/i,
      /^TODAY'S TIME-CLUE REFERENCES(?:\s*\([^)]*\))?\s*[:—-][\s\S]*?(?=\r?\n\r?\n|\[Message sent-at:|$)/,
      /^ACTIVE TASKS(?:\s*\([^)]*\))?(?:\s*[:—-][^\n]*)?(?:\r?\n(?:[-*•\d]|[ \t]+\S)[^\n]*)*(?:\r?\n)*/,
      /^THREAD ID\s*[-—:]\s*Your current thread ID is:[^\n]*(?:\r?\n)*/,
      /^SELFIE ALBUM\s*[—:-][^\n]*(?:\r?\n)*/,
      /^EMOTION SYSTEM\s*[—:-][\s\S]*?(?=\r?\n\r?\n(?!(?:Current state|HOW TO USE|- ))|\[Message sent-at:|$)/,
      /^FATIGUE SYSTEM\s*[—:-][\s\S]*?(?=\r?\n\r?\n(?!(?:When you say|IMPORTANT:|- ))|\[Message sent-at:|$)/,
      /^FILE-BASED MEMORY\s*[—:-][\s\S]*?(?=\r?\n\r?\n(?=## Relevant Memories|\[Message sent-at:|\[(?:Background run rules|How to talk here|Main conversation))|\[Message sent-at:|$)/,
    ];
    for (const pat of standalonePatterns) {
      const m = pat.exec(text);
      if (m) {
        text = text.slice(m[0].length).trimStart();
      }
    }

    if (text === before) {
      break;
    }
  }
  return text;
}

/**
 * Strip Alma / Obelisk system time prefixes, injected context shells, and trailing response
 * guidelines while preserving genuine dialogue content untouched.
 */
export function stripSystemWrappers(rawText) {
  if (typeof rawText !== "string") {
    return "";
  }
  let text = rawText.trim();
  if (!text) {
    return "";
  }

  for (const prefix of SYSTEM_BOILERPLATE_PREFIXES) {
    if (text.startsWith(prefix)) {
      return "";
    }
  }
  if (PURE_SYSTEM_NUDGE_RE.test(text)) {
    return "";
  }

  // Strip leading `[Context: ...]` system shell before stripping inline tags so `<reminder>`
  // markers are visible when identifying Alma context shells.
  text = stripLeadingAlmaContextShell(text);
  if (!text) {
    return "";
  }

  // Strip leading injected preamble sections (Relevant Memories, Background run rules,
  // How to talk here, Main conversation, ACTIVE TASKS, TODAY'S TIME-CLUE REFERENCES, etc.).
  text = stripLeadingSystemPreambleBlocks(text);
  if (!text) {
    return "";
  }

  // Strip embedded Alma system blocks (e.g. standalone TODAY'S TIME-CLUE REFERENCES or ACTIVE TASKS).
  text = text
    .replace(
      /(?:^|\r?\n)TODAY'S TIME-CLUE REFERENCES\s*\(temporary, not this user's current message\):[\s\S]*?(?=\r?\n\r?\n|\[Message sent-at:|$)/g,
      "",
    )
    .replace(
      /(?:^|\r?\n)ACTIVE TASKS(?:\s*\([^)]*\))?\s*[:—-]\s*\r?\n(?:[-*•]\s+[^\n]*(?:\r?\n|$))+/g,
      "\n",
    );

  // Handle `[Message sent-at: ...]` wrappers (including duplicated Alma/antigravity-cli copies)
  // and trailing `## Response Guidelines` boilerplate.
  if (/\[Message sent-at:/i.test(text)) {
    const rawParts = text.split(SENT_AT_TAG_RE);
    const cleanedParts = [];
    const seenParts = new Set();
    for (const part of rawParts) {
      let seg = part
        .replace(TRUNCATED_SENT_AT_RE, "")
        .replace(RESPONSE_GUIDELINES_RE, "")
        .trim();
      for (const pattern of INLINE_SYSTEM_TAG_PATTERNS) {
        seg = seg.replace(pattern, "");
      }
      seg = stripLeadingSystemPreambleBlocks(seg);
      seg = seg.replace(/\n{3,}/g, "\n\n").trim();
      if (!seg || EXACT_NOISE_TEXTS.has(seg) || PURE_SYSTEM_NUDGE_RE.test(seg)) {
        continue;
      }
      if (!seenParts.has(seg)) {
        seenParts.add(seg);
        cleanedParts.push(seg);
      }
    }
    text = cleanedParts.join("\n\n");
  } else {
    text = text.replace(RESPONSE_GUIDELINES_RE, "");
    for (const pattern of INLINE_SYSTEM_TAG_PATTERNS) {
      text = text.replace(pattern, "");
    }
    text = stripLeadingSystemPreambleBlocks(text);
  }

  text = text.replace(/\n{3,}/g, "\n\n").trim();
  if (EXACT_NOISE_TEXTS.has(text) || PURE_SYSTEM_NUDGE_RE.test(text)) {
    return "";
  }
  return text;
}

/**
 * Clean session titles if they start with injected Alma system wrappers (e.g. `[Context: ...]`
 * or `[Message sent-at: ...]`), leaving normal titles intact.
 */
export function sanitizeSessionTitle(rawTitle) {
  if (typeof rawTitle !== "string") {
    return "";
  }
  let trimmed = rawTitle.trim();
  if (!trimmed) {
    return "";
  }
  trimmed = trimmed
    .replace(/<alma_notification\b[^>]*>[\s\S]*?(?:<\/alma_notification>|$)/gi, "")
    .replace(/<system-reminder\b[^>]*>[\s\S]*?(?:<\/system-reminder>|$)/gi, "")
    .trim();
  if (
    /^\[Context:/i.test(trimmed) ||
    /^\[Message sent-at:/i.test(trimmed) ||
    /^<reminder>\s*Authoritative Local DateTime:/i.test(trimmed)
  ) {
    const cleaned = sanitizeSingleLine(stripSystemWrappers(trimmed));
    return cleaned;
  }
  return trimmed;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

export function expandUserPath(rawPath) {
  if (typeof rawPath !== "string") {
    return rawPath;
  }
  if (rawPath === "~") {
    return os.homedir();
  }
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(os.homedir(), rawPath.slice(2));
  }
  return rawPath;
}

/**
 * Parse a strict ISO-8601 date or timestamp string into a Date object.
 * Rejects loose non-ISO formats so timestamps are always auditable and sortable.
 */
export function parseStrictTimestamp(raw, fieldName = "timestamp") {
  if (typeof raw !== "string") {
    throw new MemoryValidationError(`${fieldName} is required and must be an ISO-8601 string`);
  }
  const trimmed = raw.trim();
  if (!trimmed || !ISO_TIMESTAMP_RE.test(trimmed)) {
    throw new MemoryValidationError(`invalid ISO-8601 ${fieldName}: ${JSON.stringify(raw)}`);
  }

  // Validate calendar date component strictly (rejects e.g. 2026-02-30).
  const datePart = trimmed.slice(0, 10);
  const [y, m, d] = datePart.split("-").map((v) => Number.parseInt(v, 10));
  const check = new Date(Date.UTC(y, m - 1, d));
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() + 1 !== m ||
    check.getUTCDate() !== d
  ) {
    throw new MemoryValidationError(`invalid calendar date in ${fieldName}: ${JSON.stringify(raw)}`);
  }

  const normalized = DATE_KEY_RE.test(trimmed) ? `${trimmed}T00:00:00.000Z` : trimmed.replace(" ", "T");
  const dt = new Date(normalized);
  if (Number.isNaN(dt.getTime())) {
    throw new MemoryValidationError(`unparseable ${fieldName}: ${JSON.stringify(raw)}`);
  }
  return dt;
}

/**
 * Normalize a timestamp into canonical UTC ISO-8601 (without sub-second noise unless present),
 * or return local offset ISO when requested.
 */
export function normalizeTimestamp(raw, fieldName = "timestamp") {
  const dt = parseStrictTimestamp(raw, fieldName);
  return formatUtcIsoSeconds(dt);
}

export function formatUtcIsoSeconds(dt = new Date()) {
  const iso = dt.toISOString();
  return iso.replace(/\.\d{3}Z$/, "Z");
}

export function formatLocalIsoOffset(dt = new Date()) {
  const offsetMin = -dt.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  const hh = pad2(Math.floor(abs / 60));
  const mm = pad2(abs % 60);
  return (
    `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}` +
    `T${pad2(dt.getHours())}:${pad2(dt.getMinutes())}:${pad2(dt.getSeconds())}${sign}${hh}:${mm}`
  );
}

export function parseTimeBoundMs(raw, { isEnd = false } = {}) {
  if (raw === null || raw === undefined || raw === "") {
    return null;
  }
  const trimmed = String(raw).trim();
  if (DATE_KEY_RE.test(trimmed)) {
    const dt = parseStrictTimestamp(trimmed, isEnd ? "until" : "since");
    return isEnd ? dt.getTime() + 86_400_000 - 1 : dt.getTime();
  }
  return parseStrictTimestamp(trimmed, isEnd ? "until" : "since").getTime();
}

/**
 * Normalize a memory entry key into a clean, stable identifier.
 * Keeps lowercase ASCII alphanumerics, hyphens, underscores, dots, and CJK characters.
 */
export function normalizeKey(rawKey) {
  if (typeof rawKey !== "string") {
    throw new MemoryValidationError("entry key must be a non-empty string");
  }
  const cleaned = rawKey
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^\p{L}\p{N}._-]+/gu, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!cleaned) {
    throw new MemoryValidationError(`entry key cannot be empty: ${JSON.stringify(rawKey)}`);
  }
  if (cleaned.length > 80) {
    return cleaned.slice(0, 80).replace(/-+$/g, "");
  }
  return cleaned;
}

export function sanitizeSingleLine(text) {
  if (typeof text !== "string") {
    return "";
  }
  return text.replace(/\r?\n+/g, " ").replace(/\s{2,}/g, " ").trim();
}

/**
 * Segment CJK characters with spaces so SQLite FTS5 unicode61 indexes
 * 1-char, 2-char, and N-char Chinese/Japanese/Korean phrases alongside
 * intact Latin/numeric tokens.
 */
export function segmentForFts(text) {
  if (typeof text !== "string" || !text) {
    return "";
  }
  return text.replace(CJK_CHAR_RE, " $1 ").replace(/\s+/g, " ").trim();
}

function normalizeTokenForStopword(raw) {
  let clean = String(raw || "").trim().toLowerCase();
  if (!clean) return "";
  clean = clean
    .replace(/(ha){2,}/g, "haha")
    .replace(/(he){2,}/g, "hehe")
    .replace(/(hi){2,}/g, "hihi")
    .replace(/^lo{2,}l+$/, "lol")
    .replace(/^ok{2,}$/, "ok")
    .replace(/^hm{2,}$/, "hmm")
    .replace(/^um{2,}$/, "umm")
    .replace(/^ah{2,}$/, "ah")
    .replace(/^oh{2,}$/, "oh")
    .replace(/^no{2,}$/, "no")
    .replace(/^ye+s+$/, "yes")
    .replace(/([哈呵嘿嘻嗯哦啊呀哇呃额诶哎唉噢喔啦嘛])\1+/gu, "$1$1");
  return clean;
}

function normalizeChitchatPhrase(rawQuery) {
  if (typeof rawQuery !== "string") return "";
  const stripped = rawQuery
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  if (!stripped) return "";
  return stripped
    .split(/\s+/)
    .map((tok) => normalizeTokenForStopword(tok))
    .filter(Boolean)
    .join(" ");
}

/**
 * Build a safe FTS5 MATCH expression from a user search query.
 * - Supports quoted phrases and whitespace-separated terms (ANDed).
 * - Segments CJK terms into exact FTS5 phrases so 2-char CJK words match reliably.
 * - Quotes tokens containing punctuation (e.g. `node:sqlite`, `alma.nix`, `alma-memory`).
 * - Ignores pure punctuation/emoji tokens that have no indexable word characters.
 */
export function buildSafeFtsQuery(rawQuery, { rawFts = false } = {}) {
  if (typeof rawQuery !== "string") {
    return "";
  }
  const trimmed = rawQuery.trim();
  if (!trimmed) {
    return "";
  }
  if (rawFts) {
    return trimmed;
  }

  const tokens = [];
  const tokenRe = /"([^"]+)"|(\S+)/g;
  let match;
  while ((match = tokenRe.exec(trimmed)) !== null) {
    const phrase = (match[1] ?? match[2] ?? "").trim();
    if (!phrase || !WORD_CHAR_RE.test(phrase)) continue;
    const segmented = segmentForFts(phrase);
    if (!segmented) continue;
    tokens.push(`"${segmented.replaceAll('"', '""')}"`);
  }

  return tokens.join(" AND ");
}

/**
 * Extract structured semantic concepts and flat salient terms from a natural-language query.
 * Groups compound technical identifiers (`node:sqlite`, `alma-memory`) and long CJK phrases
 * into coherent concepts so relevance & coverage gating cannot be fooled by scattered sub-parts.
 */
export function extractQueryConcepts(rawQuery, { maxConcepts = 12 } = {}) {
  if (typeof rawQuery !== "string" || !rawQuery.trim()) {
    return { concepts: [], terms: [], quotedPhrases: [] };
  }
  const safeMax = Math.max(1, Math.min(32, Number(maxConcepts) || 12));
  const seenConcept = new Set();
  const concepts = [];
  const quotedPhrases = [];

  const addConcept = ({
    term,
    variants = [],
    priority = 1,
    specific = false,
    strongTechnical = false,
    isQuoted = false,
    isLongCjk = false,
    isFilePath = false,
    primaryFileVariants = null,
  }) => {
    const norm = normalizeTokenForStopword(term);
    if (!norm || QUERY_STOPWORDS.has(norm) || CHITCHAT_EXACT_PHRASES.has(norm)) {
      return;
    }
    if (seenConcept.has(norm)) {
      return;
    }
    seenConcept.add(norm);
    const cleanVariants = [];
    const seenVar = new Set();
    for (const v of [norm, ...variants]) {
      const nv = normalizeTokenForStopword(v);
      if (!nv || nv.length < 2 || QUERY_STOPWORDS.has(nv) || seenVar.has(nv)) {
        continue;
      }
      seenVar.add(nv);
      cleanVariants.push(nv);
    }
    if (cleanVariants.length === 0) {
      return;
    }
    concepts.push({
      term: norm,
      variants: cleanVariants,
      priority,
      specific,
      strongTechnical,
      isQuoted,
      isLongCjk,
      isFilePath,
      primaryFileVariants,
      len: norm.length,
    });
  };

  // 1. Explicitly quoted phrases always have highest priority.
  const quotedRe = /"([^"]+)"/g;
  let qm;
  while ((qm = quotedRe.exec(rawQuery)) !== null) {
    const p = qm[1].trim();
    if (p.length >= 2 && WORD_CHAR_RE.test(p)) {
      const pLower = p.toLowerCase();
      if (!QUERY_STOPWORDS.has(pLower) && !CHITCHAT_EXACT_PHRASES.has(pLower)) {
        quotedPhrases.push(pLower);
        addConcept({
          term: pLower,
          priority: 4,
          specific: true,
          strongTechnical: true,
          isQuoted: true,
        });
      }
    }
  }

  // 2. Latin / technical identifiers (including compound sub-parts & file paths like `pkgs/alma-memory/src/hot-store.mjs`).
  for (const rawMatch of rawQuery.match(LATIN_TOKEN_RE) ?? []) {
    const m = rawMatch.replace(/^(?:~\/|\.{1,2}\/|\/)+/, "");
    if (m.length < 2) continue;
    const norm = normalizeTokenForStopword(m);
    if (!norm || QUERY_STOPWORDS.has(norm) || CHITCHAT_EXACT_PHRASES.has(norm)) continue;
    const isCompound = /[:._/-]/.test(m);
    if (!isCompound && PURE_SHORT_OR_REPEATED_DIGITS_RE.test(norm)) {
      continue;
    }
    const rawSegs = norm.split("/").filter(Boolean);
    const isFilePath = m.includes("/") && !/^https?:/i.test(m) && rawSegs.length >= 2;

    const subParts = [];
    let primaryFileVariants = null;

    if (isFilePath) {
      const basename = rawSegs[rawSegs.length - 1];
      const tail2 = rawSegs.slice(-2).join("/");
      const dotIdx = basename.lastIndexOf(".");
      const stem = dotIdx > 0 ? basename.slice(0, dotIdx) : basename;
      const isGenericStem = GENERIC_PATH_SEGMENTS.has(stem);

      primaryFileVariants = new Set([norm]);
      if (tail2 && tail2 !== norm) {
        subParts.push(tail2);
        primaryFileVariants.add(tail2);
      }
      if (!isGenericStem && basename.length >= 2) {
        subParts.push(basename);
        primaryFileVariants.add(basename);
      } else if (basename.length >= 2) {
        // Keep generic basename (e.g. default.nix) as a non-primary variant so it can pair with a non-generic dir.
        subParts.push(basename);
      }
      if (stem.length >= 4 && !isGenericStem && /[-_.]/.test(stem)) {
        subParts.push(stem);
      }
      for (const seg of rawSegs.slice(0, -1)) {
        const cleanSeg = seg.replace(/^\.+/, "");
        if (
          cleanSeg.length >= 3 &&
          !GENERIC_PATH_SEGMENTS.has(cleanSeg) &&
          !QUERY_STOPWORDS.has(cleanSeg) &&
          !PURE_SHORT_OR_REPEATED_DIGITS_RE.test(cleanSeg)
        ) {
          subParts.push(cleanSeg);
        }
      }
    } else if (isCompound) {
      for (const part of m.split(/[:._/-]+/)) {
        const np = normalizeTokenForStopword(part);
        if (
          np.length >= 2 &&
          !QUERY_STOPWORDS.has(np) &&
          !PURE_SHORT_OR_REPEATED_DIGITS_RE.test(np)
        ) {
          subParts.push(np);
        }
      }
    }
    const isCamelCase = /[a-z][A-Z]/.test(m);
    const isAlphaNumMix = /[a-z]/i.test(m) && /\d/.test(m);
    const strongTechnical = isCompound || isCamelCase || isAlphaNumMix;
    const isSpecific = strongTechnical || norm.length >= 3 || m !== m.toLowerCase();
    addConcept({
      term: norm,
      variants: subParts,
      priority: isFilePath ? 4 : isCompound ? 3 : 2,
      specific: isSpecific,
      strongTechnical,
      isFilePath,
      primaryFileVariants,
    });
  }

  // 3. CJK runs split by common Chinese conversational fillers/particles.
  for (const run of rawQuery.match(CJK_RUN_RE) ?? []) {
    const normalizedRun = normalizeTokenForStopword(run);
    if (!normalizedRun || QUERY_STOPWORDS.has(normalizedRun) || CHITCHAT_EXACT_PHRASES.has(normalizedRun)) {
      continue;
    }
    const segments = normalizedRun
      .replace(CJK_FILLER_SPLIT_RE, " ")
      .split(/\s+/)
      .map((s) => normalizeTokenForStopword(s))
      .filter((s) => s.length >= 2 && !QUERY_STOPWORDS.has(s) && !CHITCHAT_EXACT_PHRASES.has(s));

    for (const seg of segments) {
      if (seg.length >= 2 && seg.length <= 4) {
        const subBigrams =
          seg.length === 4 ? [seg.slice(0, 2), seg.slice(2, 4)] : [];
        addConcept({
          term: seg,
          variants: subBigrams,
          priority: 3,
          specific: seg.length >= 3,
        });
      } else if (seg.length > 4) {
        const bigrams = [];
        for (let i = 0; i < seg.length - 1; i += 1) {
          const bg = seg.slice(i, i + 2);
          if (!QUERY_STOPWORDS.has(bg) && !CHITCHAT_EXACT_PHRASES.has(bg)) {
            bigrams.push(bg);
          }
        }
        addConcept({
          term: seg,
          variants: bigrams,
          priority: 3,
          specific: true,
          isLongCjk: true,
        });
      }
    }
  }

  concepts.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    return b.len - a.len;
  });

  const limited = concepts.slice(0, safeMax);
  const flatTerms = [];
  const seenFlat = new Set();
  for (const c of limited) {
    if (!seenFlat.has(c.term)) {
      seenFlat.add(c.term);
      flatTerms.push(c.term);
    }
    for (const v of c.variants) {
      if (!seenFlat.has(v)) {
        seenFlat.add(v);
        flatTerms.push(v);
      }
    }
  }

  return { concepts: limited, terms: flatTerms, quotedPhrases };
}

/**
 * Determine whether a non-empty query is chitchat, pure emoji/punctuation, greeting,
 * short acknowledgment, or otherwise too low-information to trigger automatic memory recall.
 */
export function isLowInformationQuery(rawQuery) {
  if (typeof rawQuery !== "string") {
    return true;
  }
  const trimmed = rawQuery.trim();
  if (!trimmed) {
    return true;
  }
  if (ISO_DATE_IN_QUERY_RE.test(trimmed)) {
    return false;
  }
  if (!WORD_CHAR_RE.test(trimmed)) {
    return true;
  }

  const normalized = normalizeChitchatPhrase(trimmed);
  if (!normalized) {
    return true;
  }
  const compact = normalized.replace(/\s+/g, "");
  if (
    compact.length <= 1 ||
    PURE_SHORT_OR_REPEATED_DIGITS_RE.test(compact) ||
    CHITCHAT_EXACT_PHRASES.has(normalized) ||
    CHITCHAT_EXACT_PHRASES.has(compact) ||
    QUERY_STOPWORDS.has(normalized) ||
    QUERY_STOPWORDS.has(compact)
  ) {
    return true;
  }

  const { concepts } = extractQueryConcepts(trimmed, { maxConcepts: 12 });
  return concepts.length === 0;
}

/**
 * Extract salient domain/topic terms from a raw natural-language message or query,
 * stripping conversational stopwords/filler so Alma's auto-retrieval queries (full user messages)
 * can match relevant cold/hot records reliably without false-positive noise on greetings.
 */
export function extractSalientQueryTerms(rawQuery, { maxTerms = 12 } = {}) {
  const safeMax = Math.max(1, Math.min(32, Number(maxTerms) || 12));
  const { concepts, terms } = extractQueryConcepts(rawQuery, { maxConcepts: safeMax });
  if (concepts.length === 0) {
    return [];
  }
  // Prefer primary concept terms first, then variants up to `safeMax`.
  const ordered = [];
  const seen = new Set();
  for (const c of concepts) {
    if (!seen.has(c.term)) {
      seen.add(c.term);
      ordered.push(c.term);
    }
  }
  for (const t of terms) {
    if (!seen.has(t)) {
      seen.add(t);
      ordered.push(t);
    }
  }
  return ordered.slice(0, safeMax);
}

/**
 * Evaluate how well a cleaned candidate text + title covers the extracted query concepts.
 * Used both to tighten FTS5 relaxed fallback and to prevent false positives on system-wrapper matches.
 */
export function evaluateConceptMatch(contentText, titleText, rawQuery, { relaxed = false } = {}) {
  const { concepts, quotedPhrases } = extractQueryConcepts(rawQuery, { maxConcepts: 12 });
  if (concepts.length === 0) {
    return {
      passed: false,
      conceptCount: 0,
      matchedConcepts: 0,
      exactConceptMatches: 0,
      specificMatches: 0,
      quotedHit: false,
      titleHit: false,
      coverage: 0,
      matchedTerms: [],
    };
  }

  const contentLower = String(contentText || "").toLowerCase();
  const titleLower = String(titleText || "").toLowerCase();
  const combined = titleLower ? `${titleLower}\n${contentLower}` : contentLower;

  let quotedHit = false;
  for (const qp of quotedPhrases) {
    if (combined.includes(qp)) {
      quotedHit = true;
      break;
    }
  }

  let matchedConcepts = 0;
  let exactConceptMatches = 0;
  let specificMatches = 0;
  let strongTechnicalMatches = 0;
  let titleHit = false;
  const matchedTerms = [];

  for (const concept of concepts) {
    const exactInContent = contentLower.includes(concept.term);
    const exactInTitle = titleLower.includes(concept.term);
    if (exactInContent || exactInTitle) {
      matchedConcepts += 1;
      exactConceptMatches += 1;
      if (concept.specific) specificMatches += 1;
      if (concept.strongTechnical) strongTechnicalMatches += 1;
      if (exactInTitle) titleHit = true;
      matchedTerms.push(concept.term);
      continue;
    }

    // Partial variant matching (for compound technical IDs or long CJK phrases).
    const subVariants = concept.variants.filter((v) => v !== concept.term);
    if (subVariants.length === 0) continue;

    const hitVariants = [];
    let variantInTitle = false;
    for (const v of subVariants) {
      const inC = contentLower.includes(v);
      const inT = titleLower.includes(v);
      if (inC || inT) {
        hitVariants.push(v);
        if (inT) variantInTitle = true;
      }
    }

    if (concept.isFilePath) {
      const hitPrimary = hitVariants.some((v) => concept.primaryFileVariants?.has(v));
      if (hitPrimary || hitVariants.length >= 2) {
        matchedConcepts += 1;
        if (hitPrimary) {
          specificMatches += 1;
          strongTechnicalMatches += 1;
        }
        if (variantInTitle) titleHit = true;
        matchedTerms.push(
          hitVariants.find((v) => concept.primaryFileVariants?.has(v)) ?? hitVariants[0],
        );
      }
      continue;
    }

    // Long unpunctuated CJK phrases (>4 chars) require >= 2 distinct 2-gram hits so a single
    // accidental 2-gram like "笔记" cannot match unrelated messages.
    const requiredVariants = concept.isLongCjk && subVariants.length >= 2 ? 2 : 1;
    if (hitVariants.length >= requiredVariants) {
      matchedConcepts += 1;
      if (variantInTitle) titleHit = true;
      matchedTerms.push(hitVariants[0]);
    }
  }

  const coverage = matchedConcepts / concepts.length;
  let passed = false;

  if (matchedConcepts > 0) {
    if (quotedHit) {
      passed = true;
    } else if (!relaxed) {
      // Strict match already satisfied FTS AND; just confirm cleaned text still holds real signal.
      passed = true;
    } else if (concepts.length === 1) {
      passed = matchedConcepts >= 1;
    } else if (concepts.length === 2) {
      // Require either both concepts, or an exact match on a specific/technical concept.
      passed = matchedConcepts >= 2 || (exactConceptMatches >= 1 && specificMatches >= 1);
    } else {
      // Multi-concept natural-language fallback: require >= 2 distinct concepts matched,
      // or an exact match on a high-specificity technical identifier in title+content.
      passed = matchedConcepts >= 2 || (strongTechnicalMatches >= 1 && titleHit);
    }
  }

  return {
    passed,
    conceptCount: concepts.length,
    matchedConcepts,
    exactConceptMatches,
    specificMatches,
    strongTechnicalMatches,
    quotedHit,
    titleHit,
    coverage,
    matchedTerms,
  };
}

/**
 * Build a relaxed FTS5 OR query from salient concepts extracted out of a natural-language
 * user message. Returns "" for low-information queries or when no salient concepts exist.
 */
export function buildRelaxedFtsQuery(rawQuery, { maxTerms = 10, segmentCjk = true } = {}) {
  if (isLowInformationQuery(rawQuery)) {
    return "";
  }
  const { concepts } = extractQueryConcepts(rawQuery, { maxConcepts: maxTerms });
  if (concepts.length === 0) {
    return "";
  }

  const clauses = [];
  const seen = new Set();
  const pushTerm = (term) => {
    if (!term || seen.has(term) || clauses.length >= maxTerms) return;
    seen.add(term);
    const expr = segmentCjk ? segmentForFts(term) : term;
    if (!expr) return;
    clauses.push(`"${expr.replaceAll('"', '""')}"`);
  };

  for (const c of concepts) {
    if (c.isLongCjk) {
      pushTerm(c.term);
      // Include non-overlapping 2-grams for long CJK phrases so FTS can recall candidates
      // that will then be verified by `evaluateConceptMatch(..., { relaxed: true })`.
      for (let i = 0; i < c.variants.length; i += 2) {
        pushTerm(c.variants[i]);
      }
    } else if (c.isFilePath) {
      pushTerm(c.term);
      for (const pv of c.primaryFileVariants ?? []) {
        pushTerm(pv);
      }
      // For generic basenames (e.g. pkgs/alma-memory/default.nix), also allow basename recall
      // which is then strictly verified by `evaluateConceptMatch` (requiring dir+basename).
      for (const v of c.variants) {
        if (v.includes(".")) {
          pushTerm(v);
        }
      }
    } else {
      pushTerm(c.term);
    }
  }

  return clauses.join(" OR ");
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Parse a user-supplied file path filter (e.g. `pkgs/alma-memory/src/hot-store.mjs`,
 * `~/.config/alma/mcp.json`, or `hot-store.mjs`) into deterministic matching patterns
 * and FTS5 recall terms.
 */
export function extractFileMatchPatterns(rawFile) {
  if (rawFile === null || rawFile === undefined || rawFile === "") {
    return null;
  }
  const cleaned = String(rawFile)
    .trim()
    .replace(/^["'`]+|["'`]+$/g, "")
    .replaceAll("\\", "/")
    .replace(/^(?:~\/|\.{1,2}\/|\/)+/, "")
    .replace(/\/+$/, "");

  if (!cleaned) {
    throw new MemoryValidationError("file filter cannot be empty");
  }

  const normalized = cleaned.toLowerCase();
  const segs = normalized.split("/").filter(Boolean);
  if (segs.length === 0) {
    throw new MemoryValidationError(`invalid file filter: ${JSON.stringify(rawFile)}`);
  }

  const basename = segs[segs.length - 1];
  const dotIdx = basename.lastIndexOf(".");
  const stem = dotIdx > 0 ? basename.slice(0, dotIdx) : basename;
  const tail2 = segs.length >= 2 ? segs.slice(-2).join("/") : null;
  const isGenericBasename = GENERIC_PATH_SEGMENTS.has(stem);
  const nonGenericDirs = segs
    .slice(0, -1)
    .map((s) => s.replace(/^\.+/, ""))
    .filter((s) => s.length >= 2 && !GENERIC_PATH_SEGMENTS.has(s));

  const ftsTerms = [];
  const seen = new Set();
  for (const t of [normalized, tail2, basename]) {
    if (t && !seen.has(t)) {
      seen.add(t);
      ftsTerms.push(t);
    }
  }

  return {
    raw: String(rawFile).trim(),
    normalized,
    segs,
    basename,
    stem,
    tail2,
    isGenericBasename,
    nonGenericDirs,
    ftsTerms,
  };
}

function hasBoundaryMatch(haystack, needle) {
  if (!needle || !haystack.includes(needle)) {
    return false;
  }
  const re = new RegExp(`(?:^|[^a-z0-9_-])${escapeRegExp(needle)}(?:$|[^a-z0-9_-])`, "i");
  return re.test(haystack);
}

/**
 * Verify whether a message/session references a file path described by `extractFileMatchPatterns`.
 * Prevents generic filenames like `pkgs/alma-memory/default.nix` from false-matching unrelated
 * packages' `default.nix` while allowing specific filenames like `hot-store.mjs` to match directly.
 */
export function matchesFileReference(contentText, titleText = "", projectText = "", patterns) {
  if (!patterns) {
    return true;
  }
  const combined = [contentText, titleText, projectText]
    .filter(Boolean)
    .join("\n")
    .replaceAll("\\", "/")
    .toLowerCase();
  if (!combined) {
    return false;
  }

  if (combined.includes(patterns.normalized)) {
    return true;
  }
  if (patterns.tail2 && combined.includes(patterns.tail2)) {
    return true;
  }
  if (!patterns.isGenericBasename) {
    return hasBoundaryMatch(combined, patterns.basename);
  }
  if (patterns.segs.length === 1) {
    return hasBoundaryMatch(combined, patterns.basename);
  }
  if (!hasBoundaryMatch(combined, patterns.basename)) {
    return false;
  }
  if (patterns.nonGenericDirs.length === 0) {
    return true;
  }
  return patterns.nonGenericDirs.some((dir) => combined.includes(dir));
}

export function atomicWriteText(targetPath, content, { renameSync = fs.renameSync } = {}) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const base = path.basename(targetPath);
  const tmpPath = path.join(dir, `.${base}.${process.pid}.${crypto.randomUUID()}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, "wx", 0o644);
    const buf = Buffer.from(content, "utf8");
    let offset = 0;
    while (offset < buf.length) {
      offset += fs.writeSync(fd, buf, offset, buf.length - offset);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors during cleanup.
      }
    }
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

export function withLock(lockPath, fn, { enabled = true } = {}) {
  if (!enabled) {
    return fn();
  }
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  const acquire = () => {
    const fd = fs.openSync(lockPath, "wx", 0o600);
    try {
      fs.writeSync(fd, `${process.pid}\n`);
    } finally {
      fs.closeSync(fd);
    }
  };

  try {
    acquire();
  } catch (err) {
    if (err && err.code === "EEXIST") {
      try {
        const rawPid = Number.parseInt(fs.readFileSync(lockPath, "utf8").trim(), 10);
        if (!isProcessAlive(rawPid)) {
          fs.rmSync(lockPath, { force: true });
          acquire();
        } else {
          throw new MemoryError("another alma-memory instance is already running");
        }
      } catch (innerErr) {
        if (innerErr instanceof MemoryError) {
          throw innerErr;
        }
        throw new MemoryError("another alma-memory instance is already running", {
          cause: innerErr,
        });
      }
    } else {
      throw err;
    }
  }

  let result;
  try {
    result = fn();
  } catch (err) {
    fs.rmSync(lockPath, { force: true });
    throw err;
  }

  if (result && typeof result.then === "function") {
    return result.finally(() => {
      fs.rmSync(lockPath, { force: true });
    });
  }

  fs.rmSync(lockPath, { force: true });
  return result;
}

export function findExecutableOnPath(binName) {
  const pathEnv = process.env.PATH || "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binName);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Keep scanning.
    }
  }
  return null;
}

export function truncateText(text, maxChars) {
  if (text.length <= maxChars) {
    return text;
  }
  const headLen = Math.max(1, maxChars - 24);
  return `${text.slice(0, headLen).trimEnd()}\n... [truncated]`;
}
