import { useState } from "react";
import { renderMessage, errorI18n } from "@llm-chat/i18n";
import { getLocale, useLocale, type DisplayMessage } from "./i18n";

export interface ValidationDetailsSummary {
  messages: string[];
  fields: Record<string, string[]>;
}

/** Extract root- and field-level messages from Zod's z.treeifyError() payload. */
export function extractValidationDetails(details: unknown): ValidationDetailsSummary {
  const messages: string[] = [];
  const fields: Record<string, string[]> = {};
  const seen = new Set<string>();

  const pushMessage = (text: string, fieldKey?: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (fieldKey) {
      const list = (fields[fieldKey] ??= []);
      if (!list.includes(trimmed)) list.push(trimmed);
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      messages.push(trimmed);
    }
  };

  const visit = (node: unknown, path: string[], depth: number) => {
    if (!node || typeof node !== "object" || depth > 8) return;
    const record = node as Record<string, unknown>;
    const topField = path[0];
    if (Array.isArray(record.errors)) {
      for (const item of record.errors) {
        if (typeof item === "string") pushMessage(item, topField);
      }
    }
    if (record.properties && typeof record.properties === "object" && !Array.isArray(record.properties)) {
      for (const [key, child] of Object.entries(record.properties as Record<string, unknown>)) {
        visit(child, [...path, key], depth + 1);
      }
    }
    if (Array.isArray(record.items)) {
      record.items.forEach((child, index) => visit(child, [...path, String(index)], depth + 1));
    }
  };

  visit(details, [], 0);
  return { messages, fields };
}

function appendValidationDetails(base: string, details: unknown): string {
  const { messages } = extractValidationDetails(details);
  if (!messages.length) return base;
  const locale = getLocale();
  const detailText = messages.join(locale === "zh-CN" ? "；" : "; ");
  if (base.includes(detailText)) return base;
  return locale === "zh-CN" ? `${base}：${detailText}` : `${base}: ${detailText}`;
}

export function displayError(value: unknown): string {
  if (value && typeof value === "object" && "message" in value && typeof value.message === "string") {
    const i18n = errorI18n(value);
    const base = renderMessage(getLocale(), { message: value.message, ...(i18n ? { i18n } : {}) });
    const details = "details" in value ? (value as { details?: unknown }).details : undefined;
    return details !== undefined ? appendValidationDetails(base, details) : base;
  }
  return String(value);
}
export function useErrorState(initial: string | null = null): [string | null, (value: unknown) => void] {
  useLocale();
  const [value, setValue] = useState<unknown>(initial);
  return [value === null ? null : displayError(value), (next) => setValue(next)];
}
export function errorDisplayMessage(value: unknown): DisplayMessage {
  const i18n = errorI18n(value);
  const details = value && typeof value === "object" && "details" in value ? (value as { details?: unknown }).details : undefined;
  if (details !== undefined && extractValidationDetails(details).messages.length > 0) {
    return { message: displayError(value) };
  }
  return { message: value instanceof Error ? value.message : String(value), ...(i18n ? { i18n } : {}) };
}
