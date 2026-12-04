"use client";

import { useEffect, useRef, useState } from "react";
import { Modal } from "@/components/ui/Modal";
import {
  describeImportFailure,
  postImportBatch,
  postPhotoOcr,
  type ImportBatchResult,
  type OcrPreview,
} from "./prepParentClient";

/**
 * Parent import drawer (Mistake Vault): CSV/text paste through
 * POST /api/prep/import/batch, and photo OCR through
 * POST /api/prep/import/photo-ocr preview → confirm with the returned token.
 * Built on the shared Modal primitive. A failure — parse errors, a rejected
 * batch, an unsupported format, an expired preview token — is shown
 * explicitly; success text appears only after a 2xx with a well-formed
 * result, and "0 imported" is never styled as success.
 */

const DOMAIN_LABELS: Record<string, string> = {
  verbal_synonym: "同义词",
  verbal_analogy: "类比",
  reading: "阅读",
};

const FOCUS_CLASSES =
  "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-forest-600";

type PrepImportDrawerProps = {
  isOpen: boolean;
  onClose: () => void;
  childId: string;
  childName: string;
  /** The server's 500-row cap (src/lib/prep/import.ts), read server-side. */
  maxImportItems: number;
};

type TextPhase = "idle" | "submitting" | "done" | "error";
type PhotoPhase = "pick" | "uploading" | "preview" | "confirming" | "done" | "error";

export function PrepImportDrawer({
  isOpen,
  onClose,
  childId,
  childName,
  maxImportItems,
}: PrepImportDrawerProps) {
  const [tab, setTab] = useState<"text" | "photo">("text");

  const [textInput, setTextInput] = useState("");
  const [textPhase, setTextPhase] = useState<TextPhase>("idle");
  const [textResult, setTextResult] = useState<ImportBatchResult | null>(null);
  const [textError, setTextError] = useState<string | null>(null);

  const [file, setFile] = useState<File | null>(null);
  const [photoPhase, setPhotoPhase] = useState<PhotoPhase>("pick");
  const [preview, setPreview] = useState<OcrPreview | null>(null);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [photoResult, setPhotoResult] = useState<ImportBatchResult | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);

  // A reopened drawer starts clean: no stale result or preview lingers.
  useEffect(() => {
    if (!isOpen) return;
    setTab("text");
    setTextInput("");
    setTextPhase("idle");
    setTextResult(null);
    setTextError(null);
    setFile(null);
    setPhotoPhase("pick");
    setPreview(null);
    setPhotoError(null);
    setPhotoResult(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
  }, [isOpen]);

  const handleTextSubmit = async () => {
    if (textInput.trim() === "") {
      setTextPhase("error");
      setTextError("请先粘贴要导入的内容。");
      setTextResult(null);
      return;
    }
    setTextPhase("submitting");
    setTextError(null);
    setTextResult(null);

    const result = await postImportBatch({
      childId,
      source: "csv_import",
      text: textInput,
    });
    if (!result.ok) {
      setTextPhase("error");
      setTextError(describeImportFailure(result.status, false));
      setTextResult(null);
      return;
    }
    setTextPhase("done");
    setTextResult(result.result);
    if (result.result.inserted > 0) {
      // Imported rows are gone from the input so a second click cannot
      // double-import them; errors stay visible in the result.
      setTextInput("");
    }
  };

  const handlePhotoUpload = async () => {
    if (!file) return;
    setPhotoPhase("uploading");
    setPhotoError(null);
    setPreview(null);
    setPhotoResult(null);

    const result = await postPhotoOcr(childId, file);
    if (!result.ok) {
      setPhotoPhase("error");
      setPhotoError(describeImportFailure(result.status, true));
      return;
    }
    setPreview(result.preview);
    setPhotoPhase("preview");
  };

  const handlePhotoConfirm = async () => {
    if (!preview) return;
    setPhotoPhase("confirming");
    setPhotoError(null);

    const result = await postImportBatch({
      childId,
      source: "photo_ocr",
      items: [preview.fields],
      previewToken: preview.previewToken,
    });
    if (!result.ok) {
      setPhotoPhase("error");
      setPhotoError(describeImportFailure(result.status, true));
      if (result.status === 401) {
        // The preview token expired or is invalid: the preview is no longer
        // confirmable, so it is dropped rather than shown as importable.
        setPreview(null);
      }
      return;
    }
    setPhotoPhase("done");
    setPhotoResult(result.result);
    setPreview(null);
    setFile(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const resetPhoto = () => {
    setFile(null);
    setPreview(null);
    setPhotoResult(null);
    setPhotoError(null);
    setPhotoPhase("pick");
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} title={`导入错题 — ${childName}`} size="lg">
      <div role="dialog" aria-modal="true" aria-label={`为 ${childName} 导入错题`} data-testid="prep-import-drawer" className="space-y-space-4">
        <div className="flex gap-2" role="tablist" aria-label="导入方式">
          {(
            [
              ["text", "文本 / CSV"],
              ["photo", "拍照识别"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              data-testid={`import-tab-${key}`}
              onClick={() => setTab(key)}
              className={`rounded-radius-md px-space-4 py-space-2 text-ui-sm font-medium min-h-[44px] transition-colors duration-fast ${FOCUS_CLASSES} ${
                tab === key
                  ? "bg-forest-500 text-white"
                  : "bg-forest-50 text-forest-600 hover:bg-forest-100"
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {tab === "text" ? (
          <div className="space-y-space-3" data-testid="import-text-panel">
            <p className="text-ui-xs text-ink-500">
              每行一条：<code>word,单词,释义[,音标]</code> 或{" "}
              <code>question,领域,题干,选项A|选项B|...,答案[,错因]</code>
              ；领域为 verbal_synonym、verbal_analogy 或 reading；# 开头为注释。单次最多导入{" "}
              {maxImportItems} 条。
            </p>
            <label className="block text-ui-sm font-medium text-forest-700" htmlFor="import-csv-textarea">
              粘贴内容
            </label>
            <textarea
              id="import-csv-textarea"
              value={textInput}
              onChange={(event) => {
                setTextInput(event.target.value);
                if (textPhase === "error") {
                  setTextPhase("idle");
                  setTextError(null);
                }
              }}
              rows={8}
              data-testid="import-csv-input"
              placeholder={"word,abate,减少\nquestion,verbal_synonym,lucid,clear|muddy|rapid|hidden|fragile,clear"}
              className="w-full rounded-radius-md border-2 border-ink-300 px-space-4 py-space-3 text-ui-sm focus:border-forest-500 focus:outline-none"
            />
            {textPhase === "error" && textError ? (
              <p className="text-ui-sm text-coral-600" role="alert" data-testid="import-error">
                {textError}
              </p>
            ) : null}
            {textPhase === "done" && textResult ? (
              <ImportResultView result={textResult} onContinue={() => setTextPhase("idle")} />
            ) : null}
            <div className="flex justify-end">
              <button
                type="button"
                onClick={handleTextSubmit}
                disabled={textPhase === "submitting"}
                data-testid="import-csv-submit"
                className={`rounded-radius-md bg-forest-500 px-space-5 py-space-2 font-medium text-white min-h-[44px] transition-colors duration-fast hover:bg-forest-600 disabled:cursor-not-allowed disabled:opacity-50 ${FOCUS_CLASSES}`}
              >
                {textPhase === "submitting" ? "导入中…" : "导入"}
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-space-3" data-testid="import-photo-panel">
            <p className="text-ui-xs text-ink-500">
              上传单题的照片或截图，先识别预览，确认后才写入错题本（不支持 PDF）。
            </p>

            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              onChange={(event) => {
                setFile(event.target.files?.[0] ?? null);
                if (photoPhase === "error") {
                  setPhotoPhase("pick");
                  setPhotoError(null);
                }
              }}
              data-testid="import-photo-input"
              className="block w-full text-ui-sm text-ink-600 file:mr-4 file:rounded-radius-md file:border-0 file:bg-forest-50 file:px-space-4 file:py-space-2 file:text-ui-sm file:font-medium file:text-forest-600 file:min-h-[44px] hover:file:bg-forest-100"
            />

            {photoPhase === "error" && photoError ? (
              <div className="space-y-2" data-testid="import-photo-error-panel">
                <p className="text-ui-sm text-coral-600" role="alert" data-testid="import-error">
                  {photoError}
                </p>
                <button
                  type="button"
                  onClick={resetPhoto}
                  data-testid="import-photo-retry"
                  className={`rounded-radius-md border-2 border-forest-200 px-space-4 py-space-2 text-ui-sm font-medium text-forest-600 min-h-[44px] hover:bg-forest-50 ${FOCUS_CLASSES}`}
                >
                  重新选择
                </button>
              </div>
            ) : null}

            {preview ? (
              <div className="space-y-3 rounded-radius-lg border border-forest-100 bg-forest-50/70 p-space-4" data-testid="import-ocr-preview">
                <p className="text-ui-sm font-medium text-forest-700">识别预览（确认后才会写入）</p>
                <p className="text-ui-xs text-ink-500" data-testid="ocr-domain">
                  领域：{DOMAIN_LABELS[preview.fields.domain] ?? preview.fields.domain}
                </p>
                <p className="text-ui-sm text-ink-800" data-testid="ocr-prompt">
                  {preview.fields.customSnapshot.prompt}
                </p>
                <ul className="space-y-1 text-ui-sm text-ink-700" data-testid="ocr-choices">
                  {preview.fields.customSnapshot.choices.map((choice, index) => (
                    <li
                      key={index}
                      className={
                        choice === preview.fields.customSnapshot.answer
                          ? "font-bold text-forest-700"
                          : ""
                      }
                    >
                      {choice}
                      {choice === preview.fields.customSnapshot.answer ? "（答案）" : ""}
                    </li>
                  ))}
                </ul>
                <details className="text-ui-xs text-ink-500">
                  <summary>识别原文</summary>
                  <p className="mt-1 whitespace-pre-wrap" data-testid="ocr-extracted-text">
                    {preview.extractedText}
                  </p>
                </details>
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={resetPhoto}
                    data-testid="import-ocr-cancel"
                    className={`rounded-radius-md border-2 border-ink-300 px-space-4 py-space-2 text-ui-sm font-medium text-ink-600 min-h-[44px] hover:bg-white ${FOCUS_CLASSES}`}
                  >
                    放弃
                  </button>
                  <button
                    type="button"
                    onClick={handlePhotoConfirm}
                    disabled={photoPhase === "confirming"}
                    data-testid="import-ocr-confirm"
                    className={`rounded-radius-md bg-forest-500 px-space-5 py-space-2 font-medium text-white min-h-[44px] transition-colors duration-fast hover:bg-forest-600 disabled:cursor-not-allowed disabled:opacity-50 ${FOCUS_CLASSES}`}
                  >
                    {photoPhase === "confirming" ? "导入中…" : "确认导入"}
                  </button>
                </div>
              </div>
            ) : null}

            {photoPhase === "done" && photoResult ? (
              <ImportResultView result={photoResult} onContinue={resetPhoto} />
            ) : null}

            {!preview && photoPhase !== "done" ? (
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={handlePhotoUpload}
                  disabled={!file || photoPhase === "uploading"}
                  data-testid="import-photo-upload"
                  className={`rounded-radius-md bg-forest-500 px-space-5 py-space-2 font-medium text-white min-h-[44px] transition-colors duration-fast hover:bg-forest-600 disabled:cursor-not-allowed disabled:opacity-50 ${FOCUS_CLASSES}`}
                >
                  {photoPhase === "uploading" ? "识别中…" : "识别图片"}
                </button>
              </div>
            ) : null}
          </div>
        )}
      </div>
    </Modal>
  );
}

function ImportResultView({
  result,
  onContinue,
}: {
  result: ImportBatchResult;
  onContinue: () => void;
}) {
  const success = result.inserted > 0;
  return (
    <div
      className={`space-y-2 rounded-radius-lg border p-space-3 ${
        success ? "border-forest-200 bg-forest-50" : "border-coral-200 bg-coral-50"
      }`}
      data-testid="import-result"
      data-inserted={result.inserted}
    >
      <p
        className={`text-ui-sm font-medium ${success ? "text-forest-700" : "text-coral-600"}`}
        role="status"
        data-testid={success ? "import-success" : "import-none"}
      >
        {success ? `已导入 ${result.inserted} 条。` : "没有导入任何条目。"}
      </p>
      {result.errors.length > 0 ? (
        <ul className="space-y-1 text-ui-xs text-coral-600" data-testid="import-error-list">
          {result.errors.map((entry, key) => (
            <li
              key={key}
              data-testid="import-error-entry"
              data-line={entry.line}
              data-index={entry.index}
            >
              {entry.line != null
                ? `第 ${entry.line} 行：${entry.reason}`
                : `第 ${(entry.index ?? 0) + 1} 条：${entry.reason}`}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex justify-end">
        <button
          type="button"
          onClick={onContinue}
          data-testid="import-continue"
          className={`rounded-radius-md border-2 border-forest-200 px-space-4 py-space-2 text-ui-sm font-medium text-forest-600 min-h-[44px] hover:bg-white ${FOCUS_CLASSES}`}
        >
          继续导入
        </button>
      </div>
    </div>
  );
}
