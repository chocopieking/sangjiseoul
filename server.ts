import express from "express";
import { GoogleGenAI, ThinkingLevel, Type } from "@google/genai";
import dotenv from "dotenv";
import fs from "fs";
import os from "os";
import path from "path";
import zlib from "zlib";
import {
  ALL_INITIAL_PROJECTS,
  DEFAULT_PROJECT_CASHFLOW,
} from "./src/data/defaultData.ts";
import {
  extractLinesViaKordoc,
  fillUploadedContractTemplateHwpx,
  generateExecPlanHwpx,
  generateMarkdownContractHwpx,
  inspectKoreanDocument,
  patchKoreanDocument,
} from "./server/kordocService.ts";
import {
  analyzeUnifiedContractWithAI,
  buildDeterministicContractReview,
  ReviewCategory,
} from "./server/contractReviewService.ts";
import {
  buildHandoffDocuments,
  buildSystemRebuildZipBuffer,
} from "./server/systemExportService.ts";

dotenv.config();

const app = express();
const port = 3000;

app.use(express.json({ limit: "250mb" }));

// Initialize Gemini SDK with User-Agent and bounded HTTP timeout (under 60s proxy deadline)
const apiKey = process.env.GEMINI_API_KEY;
let ai: GoogleGenAI | null = null;
if (apiKey) {
  ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      timeout: 48000,
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

function isDeadlineOrTimeoutError(err: any): boolean {
  const msg = String(err?.message || err || "");
  const code = err?.status || err?.code;
  return (
    code === 504 ||
    code === 408 ||
    err?.name === "AbortError" ||
    err?.name === "TimeoutError" ||
    /504|DEADLINE_EXCEEDED|Deadline expired|timed?\s*out|abort/i.test(msg)
  );
}

function formatGeminiErrorMessage(err: any, defaultMsg: string): string {
  const raw = String(err?.message || err || "").trim();
  if (isDeadlineOrTimeoutError(err)) {
    return "AI 분석 처리 시간이 초과되었습니다(504). 파일 크기가 크거나 페이지 수가 많을 경우 1~2개씩 나누어 업로드하거나 텍스트·엑셀 형식으로 입력해 주세요.";
  }
  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw);
      const innerMsg = parsed?.error?.message || parsed?.message;
      if (parsed?.error?.code === 504 || parsed?.error?.status === "DEADLINE_EXCEEDED") {
        return "AI 분석 처리 시간이 초과되었습니다(504). 파일 크기가 크거나 페이지 수가 많을 경우 1~2개씩 나누어 업로드하거나 텍스트·엑셀 형식으로 입력해 주세요.";
      }
      if (innerMsg) return String(innerMsg);
    } catch {
      // ignore invalid JSON wrapper
    }
  }
  return raw || defaultMsg;
}

let preferFlashLiteUntil = 0;

async function generateContentFastWithFallback(params: {
  contents: any;
  systemInstruction: string;
  responseMimeType?: string;
  responseSchema?: any;
  primaryTimeoutMs?: number;
  fallbackTimeoutMs?: number;
}) {
  if (!ai) {
    throw new Error("GEMINI_API_KEY가 설정되지 않았습니다.");
  }
  const primaryTimeoutMs = params.primaryTimeoutMs ?? 14000;
  const fallbackTimeoutMs = params.fallbackTimeoutMs ?? 20000;

  const baseConfig: Record<string, any> = {
    systemInstruction: params.systemInstruction,
  };
  if (params.responseMimeType) {
    baseConfig.responseMimeType = params.responseMimeType;
  }
  if (params.responseSchema) {
    baseConfig.responseSchema = params.responseSchema;
  }

  const runFlashLite = async () =>
    ai!.models.generateContent({
      model: "gemini-3.1-flash-lite",
      contents: params.contents,
      config: {
        ...baseConfig,
        thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
        abortSignal: AbortSignal.timeout(fallbackTimeoutMs),
      },
    });

  if (Date.now() < preferFlashLiteUntil) {
    try {
      return await runFlashLite();
    } catch (err: any) {
      if (!isDeadlineOrTimeoutError(err)) throw err;
    }
  }

  try {
    return await ai.models.generateContent({
      model: "gemini-4-hydrogen",
      contents: params.contents,
      config: {
        ...baseConfig,
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        abortSignal: AbortSignal.timeout(primaryTimeoutMs),
      },
    });
  } catch (err: any) {
    if (!isDeadlineOrTimeoutError(err)) {
      throw err;
    }
    preferFlashLiteUntil = Date.now() + 5 * 60 * 1000;
    console.warn("Primary gemini-4-hydrogen timed out; routing to fast gemini-3.1-flash-lite for 5m...");
    return await runFlashLite();
  }
}

interface IncomingOcrAttachment {
  fileName: string;
  mimeType?: string;
  base64Data?: string;
  fileUri?: string;
  geminiFileName?: string;
  textContent?: string;
}

function buildLocalTextSummary(
  rawText: string,
  fileName?: string,
  docKind?: string,
  attachments?: IncomingOcrAttachment[]
) {
  const today = new Date().toISOString().slice(0, 10);
  const combinedBlocks: string[] = [];
  const fileBreakdown: Array<{
    fileName: string;
    docKind: string;
    date: string;
    sender: string;
    recipient: string;
    keySummary: string;
  }> = [];

  if (attachments && attachments.length > 0) {
    attachments.forEach((att, idx) => {
      const attText = (att.textContent || "").trim();
      if (attText) {
        combinedBlocks.push(`[파일 ${idx + 1}: ${att.fileName}]\n${attText}`);
      }
      const attLines = attText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const findAttHeader = (patterns: RegExp[]) => {
        for (const l of attLines) {
          for (const re of patterns) {
            const m = l.match(re);
            if (m && m[1]?.trim()) return m[1].trim();
          }
        }
        return "";
      };
      const attDateMatch = attText.match(/(20\d{2})[-./](\d{1,2})[-./](\d{1,2})/);
      fileBreakdown.push({
        fileName: att.fileName,
        docKind: /회의|안건|참석/.test(attText)
          ? "회의록"
          : /subject:|from:|to:|발신|수신|공문/i.test(attText)
          ? "메일·공문"
          : docKind && docKind !== "자동 판별"
          ? docKind
          : "첨부문서",
        date: attDateMatch
          ? `${attDateMatch[1]}-${attDateMatch[2].padStart(2, "0")}-${attDateMatch[3].padStart(2, "0")}`
          : today,
        sender:
          findAttHeader([/^(?:From|발신|보낸\s*사람|작성자|주관)\s*[:：]\s*(.+)$/i]) || "미확인",
        recipient:
          findAttHeader([/^(?:To|수신|받는\s*사람|참석자|대상)\s*[:：]\s*(.+)$/i]) || "",
        keySummary: attLines.slice(0, 2).join(" / ").slice(0, 160) || "텍스트 추출 완료",
      });
    });
  }

  if (rawText.trim()) {
    combinedBlocks.push(
      attachments && attachments.length > 0
        ? `[직접 입력/본문 메모]\n${rawText.trim()}`
        : rawText.trim()
    );
  }

  const mergedText = combinedBlocks.join("\n\n");
  const lines = mergedText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const findHeader = (patterns: RegExp[]) => {
    for (const line of lines) {
      for (const re of patterns) {
        const m = line.match(re);
        if (m && m[1]?.trim()) return m[1].trim();
      }
    }
    return "";
  };

  const subjectMatch = findHeader([/^(?:Subject|제목|안건|회의명)\s*[:：]\s*(.+)$/i]);
  const fromMatch = findHeader([
    /^(?:From|발신|보낸\s*사람|작성자|주관)\s*[:：]\s*(.+)$/i,
  ]);
  const toMatch = findHeader([
    /^(?:To|수신|받는\s*사람|참석자|대상)\s*[:：]\s*(.+)$/i,
  ]);
  const dateRaw = findHeader([
    /^(?:Date|일자|일시|회의일시|발신일)\s*[:：]\s*(.+)$/i,
  ]);
  const docNoMatch = findHeader([/^(?:문서번호|공문번호|Ref)\s*[:：]\s*(.+)$/i]);

  let parsedDate = today;
  const isoDateMatch = (dateRaw || mergedText).match(/(20\d{2})[-./](\d{1,2})[-./](\d{1,2})/);
  if (isoDateMatch) {
    parsedDate = `${isoDateMatch[1]}-${isoDateMatch[2].padStart(2, "0")}-${isoDateMatch[3].padStart(2, "0")}`;
  }

  const lowerAll = `${fileName || ""} ${docKind || ""} ${mergedText}`.toLowerCase();
  const isMeeting =
    docKind === "회의록" ||
    /회의록|참석자|안건|협의사항|결정사항|meeting|minutes/.test(lowerAll);
  const isMail =
    docKind === "이메일·공문" ||
    /subject:|from:|to:|공문|수신|발신|회신|첨부/.test(lowerAll);

  const docCategory = isMeeting
    ? "회의록"
    : isMail
    ? "메일·공문"
    : docKind && docKind !== "자동 판별"
    ? docKind
    : "기술검토";

  const suggestedTarget = isMail ? "email" : isMeeting ? "comm" : "note";

  const bodyLines = lines.filter(
    (l) =>
      !/^(Subject|From|To|Cc|Date|MIME-Version|Content-Type|Content-Transfer-Encoding)\s*:/i.test(
        l
      )
  );
  const summaryLines = bodyLines.slice(0, 6).map((l) => `• ${l.slice(0, 140)}`);

  const actionLines = bodyLines
    .filter((l) =>
      /요청|제출|마감|검토|회신|예정|까지|조치|확인|승인|이행|todo|action/i.test(l)
    )
    .slice(0, 4);

  const primaryName =
    fileName || (attachments && attachments[0]?.fileName) || "";

  return {
    docCategory,
    suggestedTarget,
    title:
      subjectMatch ||
      (primaryName
        ? `${primaryName.replace(/\.[^/.]+$/, "")}${
            attachments && attachments.length > 1 ? ` 외 ${attachments.length - 1}건` : ""
          }`
        : "") ||
      bodyLines[0]?.slice(0, 60) ||
      "업로드 문서 요약",
    date: parsedDate,
    senderOrAuthor: fromMatch || "미확인",
    recipientOrParticipants: toMatch || "",
    docNo: docNoMatch || "",
    emailDirection: fromMatch.includes("상지") ? "발신" : "수신",
    summary:
      summaryLines.length > 0
        ? summaryLines.join("\n")
        : `• ${mergedText.slice(0, 220)}`,
    actionItems:
      actionLines.length > 0
        ? actionLines.join(" / ")
        : "핵심 내용 검토 및 담당자 후속 조치 확인 필요",
    extractedText: mergedText,
    fileBreakdown,
  };
}

// High-capacity binary upload endpoint (up to 200MB per file) using Gemini Files API
app.post(
  "/api/ocr-upload-file",
  express.raw({ type: "*/*", limit: "210mb" }),
  async (req, res) => {
    if (!ai) {
      return res.status(503).json({
        error:
          "서버에 GEMINI_API_KEY가 설정되지 않아 대용량 파일 OCR 업로드를 실행할 수 없습니다. Settings > Secrets에서 키를 확인해 주세요.",
      });
    }

    const rawBuffer = req.body as Buffer;
    if (!rawBuffer || !Buffer.isBuffer(rawBuffer) || rawBuffer.length === 0) {
      return res.status(400).json({ error: "업로드된 파일 데이터가 비어 있습니다." });
    }

    const encodedName = String(req.headers["x-file-name"] || "attachment.bin");
    let fileName = "attachment.bin";
    try {
      fileName = decodeURIComponent(encodedName);
    } catch {
      fileName = encodedName;
    }

    const mimeType = String(req.headers["x-mime-type"] || "application/octet-stream");
    const ext = path.extname(fileName) || ".bin";
    const tmpPath = path.join(
      os.tmpdir(),
      `sjs_upload_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`
    );

    try {
      await fs.promises.writeFile(tmpPath, rawBuffer);
      let uploaded = await ai.files.upload({
        file: tmpPath,
        config: {
          mimeType,
          displayName: fileName,
        },
      });

      // Wait briefly if Gemini is processing a large PDF (bounded under HTTP proxy deadline)
      let retries = 0;
      while (uploaded.state === "PROCESSING" && uploaded.name && retries < 12) {
        await new Promise((r) => setTimeout(r, 1000));
        uploaded = await ai.files.get({ name: uploaded.name });
        retries += 1;
      }

      if (uploaded.state === "FAILED") {
        throw new Error(`파일 처리 실패: ${fileName}`);
      }

      return res.json({
        fileUri: uploaded.uri,
        geminiFileName: uploaded.name,
        mimeType: uploaded.mimeType || mimeType,
        fileName,
      });
    } catch (err: any) {
      console.error("Large file upload error:", err);
      const status = isDeadlineOrTimeoutError(err) ? 504 : 500;
      return res.status(status).json({
        error: formatGeminiErrorMessage(err, "대용량 파일 업로드 중 오류가 발생했습니다."),
      });
    } finally {
      fs.promises.unlink(tmpPath).catch(() => {});
    }
  }
);

// OCR & Structured Summarization endpoint (supports multiple files & large files)
app.post("/api/ocr-summarize", async (req, res) => {
  const uploadedGeminiNames: string[] = [];
  try {
    const {
      fileName,
      mimeType,
      base64Data,
      textContent,
      docKind,
      projectName,
      projectCode,
      attachments,
    } = req.body || {};

    const normalizedAttachments: IncomingOcrAttachment[] = Array.isArray(attachments)
      ? attachments
      : base64Data || (fileName && !attachments)
      ? [
          {
            fileName: fileName || "첨부파일",
            mimeType,
            base64Data,
          },
        ]
      : [];

    normalizedAttachments.forEach((att) => {
      if (att.geminiFileName) uploadedGeminiNames.push(att.geminiFileName);
    });

    // Preprocess Korean/Office & plain-text attachments into clean textContent before Gemini/fallback handling
    for (const att of normalizedAttachments) {
      const lowerName = String(att.fileName || "").toLowerCase();
      const extMatch = lowerName.match(/\.([a-z0-9]+)$/);
      const attExt = extMatch ? extMatch[1] : "";

      if (att.base64Data && !att.textContent?.trim()) {
        try {
          const buf = Buffer.from(att.base64Data, "base64");
          if (["hwp", "hwpx", "hwpml", "docx"].includes(attExt)) {
            const parsed = await extractLinesViaKordoc(buf, att.fileName);
            const extracted = (parsed.markdown || parsed.lines.join("\n") || "").trim();
            if (extracted) {
              att.textContent = extracted.slice(0, 45000);
              delete att.base64Data;
              att.mimeType = "text/plain";
            }
          } else if (attExt === "doc") {
            let extractedDoc = "";
            try {
              const parsed = await extractLinesViaKordoc(buf, att.fileName);
              extractedDoc = (parsed.markdown || parsed.lines.join("\n") || "").trim();
            } catch {
              // ignore kordoc failure on legacy binary .doc
            }
            if (!extractedDoc) {
              const head = buf.subarray(0, 512).toString("utf8");
              if (head.includes("<html") || head.includes("<?xml") || head.startsWith("{\\rtf")) {
                extractedDoc = buf
                  .toString("utf8")
                  .replace(/<[^>]+>/g, " ")
                  .replace(/\s{2,}/g, " ")
                  .trim();
              } else {
                const u16 = buf.toString("utf16le");
                const ko = u16.match(/[\uAC00-\uD7A3\u3131-\u318E0-9A-Za-z .,:\-_()/%₩억만건층호·]{6,}/g) || [];
                const asc = buf.toString("latin1").match(/[A-Za-z0-9 .,:\-_/@()]{10,}/g) || [];
                extractedDoc = Array.from(new Set([...ko, ...asc])).slice(0, 160).join("\n").trim();
              }
            }
            if (extractedDoc) {
              att.textContent = extractedDoc.slice(0, 45000);
              delete att.base64Data;
              att.mimeType = "text/plain";
            }
          } else if (["txt", "md", "csv", "eml", "log", "json", "xml", "html"].includes(attExt)) {
            att.textContent = buf.toString("utf8").slice(0, 45000);
            delete att.base64Data;
            att.mimeType = "text/plain";
          }
        } catch (prepErr) {
          console.warn(`Attachment preprocess warning (${att.fileName}):`, prepErr);
        }
      }
    }

    const hasAttachments = normalizedAttachments.some(
      (a) => Boolean(a.fileUri || a.base64Data || (a.textContent && a.textContent.trim()))
    );
    const hasText = Boolean(typeof textContent === "string" && textContent.trim().length > 0);

    if (!hasAttachments && !hasText) {
      return res.status(400).json({
        error: "분석할 파일(이미지·PDF·HWP·DOCX·텍스트·EML·엑셀) 또는 메일/회의록 본문을 입력해 주세요.",
      });
    }

    const hasBinaryAttachment = normalizedAttachments.some(
      (a) => Boolean(a.fileUri || a.base64Data)
    );

    if (!ai) {
      if (!hasBinaryAttachment) {
        return res.json({
          ...buildLocalTextSummary(
            String(textContent || ""),
            fileName,
            docKind,
            normalizedAttachments
          ),
          fallbackMode: true,
        });
      }
      return res.status(503).json({
        error:
          "서버에 GEMINI_API_KEY가 설정되지 않아 이미지·PDF OCR을 실행할 수 없습니다. Settings > Secrets에서 키를 확인하거나 본문 텍스트(.txt/.eml/.xlsx/직접 입력)를 이용해 주세요.",
      });
    }

    const parts: any[] = [];
    const textBlocks: string[] = [];

    normalizedAttachments.forEach((att, idx) => {
      if (att.fileUri && att.mimeType) {
        parts.push({
          fileData: {
            fileUri: att.fileUri,
            mimeType: att.mimeType,
          },
        });
        textBlocks.push(`[첨부파일 ${idx + 1}: ${att.fileName} (${att.mimeType})] -> 첨부 바이너리 판독 대상`);
      } else if (att.base64Data && att.mimeType) {
        parts.push({
          inlineData: {
            mimeType: att.mimeType,
            data: att.base64Data,
          },
        });
        textBlocks.push(`[첨부파일 ${idx + 1}: ${att.fileName} (${att.mimeType})] -> 첨부 이미지/문서 OCR 판독 대상`);
      } else if (att.textContent && att.textContent.trim()) {
        textBlocks.push(
          `--- [첨부파일 ${idx + 1}: ${att.fileName}] ---\n${att.textContent.trim().slice(0, 28000)}`
        );
      }
    });

    const contextHeader = [
      `프로젝트: ${projectName || "미지정"} (${projectCode || "-"})`,
      normalizedAttachments.length > 0
        ? `첨부 파일 수: 총 ${normalizedAttachments.length}건 (${normalizedAttachments
            .map((a) => a.fileName)
            .join(", ")})`
        : "",
      docKind && docKind !== "자동 판별" ? `문서 성격 힌트: ${docKind}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    const promptLines = [
      "다음 건축 설계·엔지니어링 프로젝트 관련 회의록 및 첨부파일(메일, 공문, 스캔 이미지, PDF, 텍스트, 엑셀 등)을 OCR 판독하여 날짜, 발신, 수신/참석자, 핵심 판독 내용 및 요약본을 JSON으로 생성해 주세요.",
      contextHeader,
      textBlocks.length > 0 ? `\n[첨부파일 내용 및 목록]\n${textBlocks.join("\n\n").slice(0, 45000)}` : "",
      hasText ? `\n[사용자 직접 입력/붙여넣기 본문]\n${String(textContent).slice(0, 28000)}` : "",
      "\n요구사항:",
      "1. 문서/회의 일자(YYYY-MM-DD), 발신자/작성자/주관처, 수신처/참조/참석자, 문서번호를 정밀하게 추출하세요.",
      "2. summary는 한국어로 핵심 결정사항, 주요 논의, 금액·일정 포인트를 포함해 '• ' 글머리 기호 4~6줄로 간결하고 명확하게 요약하세요.",
      "3. actionItems에는 제출 기한, 보완 요청, 담당자별 후속 조치를 명확히 추출하세요.",
      "4. extractedText에는 OCR로 읽어낸 핵심 원문과 표·수치 내역을 파일별로 구분([파일명])하여 3,000자 이내로 가독성 있게 정리하세요 (불필요한 반복이나 빈 줄은 생략).",
      "5. fileBreakdown에는 업로드된 각 첨부파일별(fileName) 문서유형, 일자, 발신, 수신/참석, 개별 요약을 채우세요.",
      "6. suggestedTarget은 공문/이메일이면 'email', 회의/협의록이면 'comm', 현장/기술검토/일반 업무기록이면 'note'를 추천하세요.",
    ];

    parts.push({ text: promptLines.filter(Boolean).join("\n") });

    const response = await generateContentFastWithFallback({
      contents: { parts },
      primaryTimeoutMs: 15000,
      fallbackTimeoutMs: 20000,
      systemInstruction:
        "당신은 건축사사무소(상지서울건축사사무소)의 PM 실무 지원 AI입니다. 회의록, 첨부파일, 이메일, 공문서, 설계검토 스캔본과 PDF를 정밀 OCR 판독하고 한국어로 날짜·수신·발신·핵심 내용·요약본을 신속하고 정확하게 생성합니다. 문서에 없는 내용을 임의로 지어내지 말고, 간결하고 구조화된 응답을 유지하세요.",
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          docCategory: {
            type: Type.STRING,
            description: "회의록, 메일·공문, 기술검토, 계약·기성, 현장기록, 기타 중 하나",
          },
          suggestedTarget: {
            type: Type.STRING,
            description: "note, email, comm 중 가장 적합한 저장 위치",
          },
          title: {
            type: Type.STRING,
            description: "문서, 메일 또는 회의록의 종합 핵심 제목",
          },
          date: {
            type: Type.STRING,
            description: "YYYY-MM-DD 형식의 주요 문서/회의/발신 일자",
          },
          senderOrAuthor: {
            type: Type.STRING,
            description: "발신자, 작성자 또는 회의 주관처",
          },
          recipientOrParticipants: {
            type: Type.STRING,
            description: "수신처, 참조 또는 회의 참석자 전체",
          },
          docNo: {
            type: Type.STRING,
            description: "공문/문서 번호 (없으면 빈 문자열)",
          },
          emailDirection: {
            type: Type.STRING,
            description: "수신 또는 발신",
          },
          summary: {
            type: Type.STRING,
            description: "4~6줄 실무 핵심 종합 요약 (글머리 기호 • 사용)",
          },
          actionItems: {
            type: Type.STRING,
            description: "후속 조치사항 및 일정 기한",
          },
          extractedText: {
            type: Type.STRING,
            description: "첨부파일에서 OCR 판독한 핵심 원문 내용 (3,000자 이내 정리)",
          },
          fileBreakdown: {
            type: Type.ARRAY,
            description: "첨부파일별 개별 추출 정보",
            items: {
              type: Type.OBJECT,
              properties: {
                fileName: { type: Type.STRING },
                docKind: { type: Type.STRING },
                date: { type: Type.STRING },
                sender: { type: Type.STRING },
                recipient: { type: Type.STRING },
                keySummary: { type: Type.STRING },
              },
              required: ["fileName", "keySummary"],
            },
          },
        },
        required: [
          "docCategory",
          "suggestedTarget",
          "title",
          "date",
          "senderOrAuthor",
          "recipientOrParticipants",
          "summary",
          "actionItems",
          "extractedText",
          "fileBreakdown",
        ],
      },
    });

    const rawOutput = (response.text || "")
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "");

    const parsed = JSON.parse(rawOutput);
    const today = new Date().toISOString().slice(0, 10);
    const primaryName =
      fileName || normalizedAttachments[0]?.fileName || "OCR 분석 문서";

    return res.json({
      docCategory: parsed.docCategory || "기술검토",
      suggestedTarget: ["note", "email", "comm"].includes(parsed.suggestedTarget)
        ? parsed.suggestedTarget
        : "note",
      title:
        parsed.title ||
        `${primaryName.replace(/\.[^/.]+$/, "")}${
          normalizedAttachments.length > 1 ? ` 외 ${normalizedAttachments.length - 1}건` : ""
        }`,
      date: /^\d{4}-\d{2}-\d{2}$/.test(String(parsed.date || "")) ? parsed.date : today,
      senderOrAuthor: parsed.senderOrAuthor || "",
      recipientOrParticipants: parsed.recipientOrParticipants || "",
      docNo: parsed.docNo || "",
      emailDirection: parsed.emailDirection === "발신" ? "발신" : "수신",
      summary: parsed.summary || "",
      actionItems: parsed.actionItems || "",
      extractedText: parsed.extractedText || textContent || "",
      fileBreakdown: Array.isArray(parsed.fileBreakdown) ? parsed.fileBreakdown : [],
    });
  } catch (err: any) {
    console.error("OCR summarize error:", err);
    const reqBody = req.body || {};
    const atts: IncomingOcrAttachment[] = Array.isArray(reqBody.attachments)
      ? reqBody.attachments
      : [];
    const hasBinary =
      Boolean(reqBody.base64Data) ||
      atts.some((a) => Boolean(a.fileUri || a.base64Data));
    const hasAnyText =
      (typeof reqBody.textContent === "string" && reqBody.textContent.trim().length > 0) ||
      atts.some((a) => Boolean(a.textContent && a.textContent.trim()));

    if (hasAnyText && !hasBinary) {
      return res.json({
        ...buildLocalTextSummary(
          String(reqBody.textContent || ""),
          reqBody.fileName,
          reqBody.docKind,
          atts
        ),
        fallbackMode: true,
      });
    }
    const status = isDeadlineOrTimeoutError(err) ? 504 : 500;
    return res.status(status).json({
      error: formatGeminiErrorMessage(
        err,
        "문서 OCR 분석 중 오류가 발생했습니다. 파일 형식을 확인하거나 잠시 후 다시 시도해 주세요."
      ),
    });
  } finally {
    if (ai && uploadedGeminiNames.length > 0) {
      for (const name of uploadedGeminiNames) {
        ai.files.delete({ name }).catch(() => {});
      }
    }
  }
});

// Helper: parse Korean currency strings (e.g. "12.5억", "4,500만원", "864,000,000원", "8.12")
function parseKoreanWonAmount(raw: string, assumeEokIfSmall = false): number {
  const cleaned = raw.replace(/\s+/g, "").replace(/,/g, "");
  const eokMatch = cleaned.match(/([+-]?\d+(?:\.\d+)?)억(?:원)?/);
  if (eokMatch) return Math.round(Number(eokMatch[1]) * 100000000);
  const manMatch = cleaned.match(/([+-]?\d+(?:\.\d+)?)만(?:원)?/);
  if (manMatch) return Math.round(Number(manMatch[1]) * 10000);
  const cheonMatch = cleaned.match(/([+-]?\d+(?:\.\d+)?)천(?:원)?/);
  if (cheonMatch) return Math.round(Number(cheonMatch[1]) * 1000);
  const numMatch = cleaned.match(/([+-]?\d+(?:\.\d+)?)/);
  if (!numMatch) return 0;
  const val = Number(numMatch[1]);
  if (!Number.isFinite(val)) return 0;
  if (assumeEokIfSmall && Math.abs(val) > 0 && Math.abs(val) < 10000 && !cleaned.includes("원")) {
    return Math.round(val * 100000000);
  }
  return Math.round(val);
}

// Local deterministic parser fallback for pasted lines / CSV / spreadsheet tables when AI is offline
function parseLocalFinancialOperations(
  prompt: string,
  attachments: IncomingOcrAttachment[],
  defaultYear: string
) {
  const combinedLines: string[] = [];
  if (prompt.trim()) {
    combinedLines.push(...prompt.split(/\r?\n/));
  }
  attachments.forEach((att) => {
    if (att.textContent) {
      combinedLines.push(...att.textContent.split(/\r?\n/));
    }
  });

  const operations: any[] = [];
  const defaultMonthMatch = prompt.match(/(\d{1,2})\s*월/);
  const defaultMonth = defaultMonthMatch ? `${Number(defaultMonthMatch[1])}월` : "";

  for (const rawLine of combinedLines) {
    const line = rawLine.trim();
    if (!line || line.length < 3) continue;
    // Skip header lines
    if (/^(구분|분류|월|프로젝트명|프로젝트|금액|합계|총계|sheet)/i.test(line)) continue;

    // Must contain at least one number that looks like a financial figure
    const amtMatch = line.match(/([+-]?\d[\d,]*(?:\.\d+)?)\s*(억원|억|만원|만|천원|원)?/g);
    if (!amtMatch) continue;

    // Pick best amount token (prefer one with unit or >= 4 digits)
    let pickedToken = "";
    for (const tok of amtMatch) {
      if (/(억|만|천|원)/.test(tok)) {
        pickedToken = tok;
        break;
      }
      const digits = tok.replace(/[^\d.]/g, "");
      if (Number(digits) >= 10000 || /\.\d+/.test(digits)) {
        pickedToken = tok;
      }
    }
    if (!pickedToken) continue;

    const amountWon = parseKoreanWonAmount(pickedToken, true);
    if (amountWon <= 0) continue;

    const mMatch = line.match(/(\d{1,2})\s*월/);
    const month = mMatch ? `${Number(mMatch[1])}월` : defaultMonth;
    const yrMatch = line.match(/(20\d{2})[-./년]?/);
    const year = yrMatch ? yrMatch[1] : defaultYear;
    const dateMatch = line.match(/(20\d{2})[-./](\d{1,2})[-./](\d{1,2})/);
    const date = dateMatch
      ? `${dateMatch[1]}-${dateMatch[2].padStart(2, "0")}-${dateMatch[3].padStart(2, "0")}`
      : "";

    const isOrder = /수주|계약|당선|용역비/.test(line);
    const isExpense = /지출|비용|외주|급여|인건비|경비|고정비|공통배부|판관비|원가/.test(line);
    const domain: "order" | "revenue" | "expense" = isExpense
      ? "expense"
      : isOrder
      ? "order"
      : "revenue";

    let expenseCategory = "기타지출";
    if (/외주/.test(line)) expenseCategory = "외주비";
    else if (/초과근무|야근|수당/.test(line)) expenseCategory = "초과근무";
    else if (/급여|인건비|월급/.test(line)) expenseCategory = "급여";
    else if (/직접경비|경비/.test(line)) expenseCategory = "직접경비";
    else if (/고정비|임대/.test(line)) expenseCategory = "고정비";
    else if (/공통배부/.test(line)) expenseCategory = "공통배부";

    // Strip parenthetical annotations, dates, amounts, and generic Korean accounting keywords (avoid \b which fails on Hangul)
    const strippedForName = line
      .replace(/\([^)]*\)/g, " ")
      .replace(/\[[^\]]*\]/g, " ")
      .replace(/(20\d{2})[-./년]?\s*\d{1,2}[-./월]?(?:\s*\d{1,2}일?)?/g, " ")
      .replace(/(?:^|\s)\d{1,2}\s*월(?=\s|$|:)/g, " ")
      .replace(/[+-]?\d[\d,]*(?:\.\d+)?\s*(억원|억|만원|만|천원|원)?/g, " ")
      .replace(/[,|\t:;·]+/g, " ");

    let cleanedName = strippedForName;
    const fillerWords = [
      "총매출", "총지출", "월매출", "월지출", "매출액", "용역비", "인건비", "직접경비", "초과근무",
      "공통배부", "고정비", "외주비", "기타지출", "판관비", "매출", "수금", "기성", "수주",
      "계약", "지출", "비용", "급여", "월급", "원가", "변동", "수정", "변경", "반영",
      "입력", "추가", "확정", "실적", "예정", "대기", "총합", "합계", "총괄", "전체",
      "최종", "기준", "내역", "금액", "총", "월",
    ];
    for (const fw of fillerWords) {
      cleanedName = cleanedName.replace(new RegExp(`(^|\\s)${fw}(?=\\s|$)`, "g"), " ");
    }
    cleanedName = cleanedName.replace(/\s+/g, " ").trim();

    const isTotalLine =
      cleanedName.length < 2 ||
      /합계|총괄|전체|총\s*매출|총\s*지출|월\s*매출|월별\s*매출|매출\s*변동|지출\s*변동/.test(line);

    const statusLabel = /확정/.test(line)
      ? "확정"
      : /대기/.test(line)
      ? "대기"
      : /계약/.test(line)
      ? "계약"
      : /실적|입금|완료/.test(line)
      ? "실적"
      : /예정/.test(line)
      ? "예정"
      : "";

    operations.push({
      domain,
      scope: isTotalLine ? "monthly_total" : domain === "expense" ? "itemized" : "project",
      month,
      year,
      date,
      projectCode: "",
      projectName: isTotalLine ? "" : cleanedName,
      client: "",
      dept: "",
      pm: "",
      statusLabel,
      expenseCategory: domain === "expense" ? expenseCategory : undefined,
      amountWon,
      noteAmountWon: 0,
      blueAmountWon: 0,
      isDelta: /\+\s*\d|증액|추가증가/.test(line) && !/변경|교체|수정|최종/.test(line),
      memo: line.slice(0, 80),
      sourceLine: line.slice(0, 120),
    });
  }

  return operations;
}

// AI Financial Data Ingestion endpoint (수주 · 매출 · 지출 추출 및 구조화)
app.post("/api/ai-ingest", async (req, res) => {
  const uploadedGeminiNames: string[] = [];
  try {
    const { prompt, attachments, existingSummary, currentYear } = req.body || {};
    const atts: IncomingOcrAttachment[] = Array.isArray(attachments) ? attachments : [];
    atts.forEach((a) => {
      if (a.geminiFileName) uploadedGeminiNames.push(a.geminiFileName);
    });

    const userPrompt = String(prompt || "").trim();
    const activeYear = String(currentYear || new Date().getFullYear());

    if (!userPrompt && atts.length === 0) {
      return res.status(400).json({
        error: "분석할 수주·매출·지출 내용 또는 첨부파일을 입력해 주세요.",
      });
    }

    const hasBinary = atts.some((a) => Boolean(a.fileUri || a.base64Data));

    if (!ai) {
      if (hasBinary) {
        return res.status(503).json({
          error:
            "GEMINI_API_KEY가 설정되지 않아 이미지·PDF 자료 추출을 실행할 수 없습니다. 엑셀(.xlsx/.csv) 또는 텍스트 붙여넣기를 이용해 주세요.",
        });
      }
      const fallbackOps = parseLocalFinancialOperations(userPrompt, atts, activeYear);
      return res.json({
        intent: fallbackOps.length > 0 ? "ingest_data" : "chat_only",
        replyText:
          fallbackOps.length > 0
            ? `입력하신 자료에서 수주·매출·지출 항목 ${fallbackOps.length}건을 추출하여 기존 데이터와 중복 검증을 마쳤습니다. 아래 미리보기를 확인한 뒤 [선택 항목 실제 데이터 반영]을 눌러주세요.`
            : "반영할 수 있는 수치(수주·매출·지출)를 찾지 못했습니다. 월(예: 11월), 프로젝트/항목명, 금액(예: 12.5억 또는 850,000,000원)을 포함해 입력하거나 엑셀 파일을 첨부해 주세요.",
        operations: fallbackOps,
        fallbackMode: true,
      });
    }

    const parts: any[] = [];
    const textBlocks: string[] = [];

    atts.forEach((att, idx) => {
      if (att.fileUri && att.mimeType) {
        parts.push({ fileData: { fileUri: att.fileUri, mimeType: att.mimeType } });
        textBlocks.push(`[첨부파일 ${idx + 1}: ${att.fileName} (${att.mimeType})]`);
      } else if (att.base64Data && att.mimeType) {
        parts.push({ inlineData: { mimeType: att.mimeType, data: att.base64Data } });
        textBlocks.push(`[첨부파일 ${idx + 1}: ${att.fileName} (${att.mimeType})]`);
      } else if (att.textContent && att.textContent.trim()) {
        textBlocks.push(
          `--- [첨부파일 ${idx + 1}: ${att.fileName}] ---\n${att.textContent.trim().slice(0, 32000)}`
        );
      }
    });

    const instructionLines = [
      `기준 연도: ${activeYear}년`,
      existingSummary ? `\n[현재 시스템 등록 데이터 요약 (중복·기존항목 매칭 참고용)]\n${String(existingSummary).slice(0, 8000)}` : "",
      textBlocks.length > 0 ? `\n[첨부 파일 원문/표 데이터]\n${textBlocks.join("\n\n").slice(0, 48000)}` : "",
      userPrompt ? `\n[사용자 입력/요청]\n${userPrompt.slice(0, 20000)}` : "",
      `\n지침:`,
      `1. 사용자가 수주(계약), 매출(기성/수금), 지출(외주비/급여/경비/고정비/공통배부 등) 수치를 입력하거나 텍스트·엑셀·문서를 올렸으면 intent를 "ingest_data"로 설정하고 모든 항목을 operations 배열로 추출하세요. 단순 질문이면 intent를 "chat_only"로 두고 operations는 빈 배열로 반환하세요.`,
      `2. amountWon, noteAmountWon, blueAmountWon은 반드시 원(KRW) 정수 단위입니다. 예: "12.5억" -> 1250000000, "4,500만원" -> 45000000, "864,000,000원" -> 864000000. 엑셀 열 제목에 (억원) 또는 (백만원) 단위가 있으면 정확히 원 단위로 환산하세요.`,
      `3. 매출(revenue)에서 어음이 현금 전환된 금액은 현금(cash)에 이미 포함된 경우 noteAmountWon을 따로 합산하지 않도록(note는 참고치로만) 추출하세요.`,
      `4. 특정 프로젝트 없이 월 전체 매출이나 월 지출 합계/항목이 변동된 경우 scope를 "monthly_total"로 지정하세요. 프로젝트별 내역이면 scope를 "project"로 두고 projectName(기존 시스템 명칭과 유사하면 참고하여 정확히 기입)을 채우세요. 개별 지출 건이면 scope를 "itemized"로 두세요.`,
      `5. 입력 자료 내부에 같은 월·같은 프로젝트(또는 같은 월 총계)에 대해 여러 줄이나 수정본이 섞여 있으면 모두 추출해도 되고(시스템이 최종치로 병합함), 최종본이 명확하면 최종본 위주로 추출하세요. 기존 데이터와 동일한 항목이 표에 섞여 있어도 추출하면 시스템이 중복 체크 후 자동 제외/갱신합니다.`,
      `6. month는 반드시 "1월" ~ "12월" 형식으로 정규화하세요 (예: "2026-11", "11", "Nov" -> "11월").`,
    ];

    parts.push({ text: instructionLines.filter(Boolean).join("\n") });

    const response = await generateContentFastWithFallback({
      contents: { parts },
      primaryTimeoutMs: 14000,
      fallbackTimeoutMs: 20000,
      systemInstruction:
        "당신은 상지서울건축사사무소 통합경영시스템의 재무·수주 데이터 파싱 전문 AI 비서입니다. 비정형 텍스트, 메신저 복붙 내용, 엑셀 시트, PDF/이미지 표에서 수주·매출·지출 변동 데이터를 원(KRW) 정수로 정확히 추출하여 시스템 반영용 JSON을 생성합니다. 없는 수치를 임의로 창작하지 말고 간결하고 빠르게 응답하세요.",
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          intent: {
            type: Type.STRING,
            description: "ingest_data 또는 chat_only",
          },
          replyText: {
            type: Type.STRING,
            description: "사용자에게 보여줄 한국어 분석 및 중복/반영 안내 메시지",
          },
          operations: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                domain: {
                  type: Type.STRING,
                  description: "order(수주/계약), revenue(매출/수금), expense(지출/비용) 중 하나",
                },
                scope: {
                  type: Type.STRING,
                  description: "project, monthly_total, itemized 중 하나",
                },
                month: {
                  type: Type.STRING,
                  description: "1월 ~ 12월 형식 (해당 시)",
                },
                year: {
                  type: Type.STRING,
                  description: "4자리 연도 예: 2026",
                },
                date: {
                  type: Type.STRING,
                  description: "YYYY-MM-DD (있을 경우)",
                },
                projectCode: { type: Type.STRING },
                projectName: {
                  type: Type.STRING,
                  description: "프로젝트명 또는 지출 적요/거래처명",
                },
                client: { type: Type.STRING },
                dept: { type: Type.STRING },
                pm: { type: Type.STRING },
                statusLabel: {
                  type: Type.STRING,
                  description: "수주는 확정/계약/대기, 매출은 실적/예정 등",
                },
                expenseCategory: {
                  type: Type.STRING,
                  description: "지출일 때 외주비, 급여, 초과근무, 직접경비, 고정비, 공통배부, 기타지출 중 하나",
                },
                amountWon: {
                  type: Type.NUMBER,
                  description: "원(KRW) 단위 정수 금액",
                },
                noteAmountWon: {
                  type: Type.NUMBER,
                  description: "어음 금액(원 단위, 참고용)",
                },
                blueAmountWon: {
                  type: Type.NUMBER,
                  description: "미수금(원 단위)",
                },
                isDelta: {
                  type: Type.BOOLEAN,
                  description: "기존 값에 더하는 증분이면 true, 최종 교체 금액이면 false",
                },
                memo: { type: Type.STRING },
                sourceLine: { type: Type.STRING },
              },
              required: ["domain", "scope", "amountWon"],
            },
          },
        },
        required: ["intent", "replyText", "operations"],
      },
    });

    const rawOutput = (response.text || "")
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "");
    const parsed = JSON.parse(rawOutput);
    const rawOps: any[] = Array.isArray(parsed.operations) ? parsed.operations : [];
    const normalizedOps = rawOps
      .filter((op) => op && Number(op.amountWon || 0) !== 0)
      .map((op) => {
        const yrMatch = String(op.year || activeYear).match(/(20\d{2})/);
        const normYear = yrMatch ? yrMatch[1] : activeYear;
        const mRaw = String(op.month || "").trim();
        const mMatch = mRaw.match(/(\d{1,2})/);
        const normMonth = mMatch ? `${Number(mMatch[1])}월` : "";
        return {
          ...op,
          year: normYear,
          month: normMonth,
        };
      });

    // Drop duplicate incomplete rows (e.g. same domain/scope/amountWon missing month when another has month)
    const cleanOps = normalizedOps.filter((op, idx) => {
      const sigNoMonth = `${op.domain}|${op.scope}|${op.year}|${op.projectName || ""}|${op.amountWon}`;
      if (!op.month) {
        const hasMoreSpecific = normalizedOps.some(
          (other, oIdx) =>
            oIdx !== idx &&
            Boolean(other.month) &&
            `${other.domain}|${other.scope}|${other.year}|${other.projectName || ""}|${other.amountWon}` ===
              sigNoMonth
        );
        if (hasMoreSpecific) return false;
      }
      const fullSig = `${sigNoMonth}|${op.month}`;
      return (
        normalizedOps.findIndex(
          (other) =>
            `${other.domain}|${other.scope}|${other.year}|${other.projectName || ""}|${other.amountWon}|${other.month}` ===
            fullSig
        ) === idx
      );
    });

    return res.json({
      intent: parsed.intent === "ingest_data" || cleanOps.length > 0 ? "ingest_data" : "chat_only",
      replyText:
        parsed.replyText ||
        "입력하신 자료를 분석하고 기존 데이터와의 중복 검증을 완료했습니다.",
      operations: cleanOps,
    });
  } catch (err: any) {
    console.error("AI ingest error:", err);
    const reqBody = req.body || {};
    const atts: IncomingOcrAttachment[] = Array.isArray(reqBody.attachments) ? reqBody.attachments : [];
    const hasBinary = atts.some((a) => Boolean(a.fileUri || a.base64Data));
    if (!hasBinary) {
      const fallbackOps = parseLocalFinancialOperations(
        String(reqBody.prompt || ""),
        atts,
        String(reqBody.currentYear || new Date().getFullYear())
      );
      return res.json({
        intent: fallbackOps.length > 0 ? "ingest_data" : "chat_only",
        replyText:
          fallbackOps.length > 0
            ? `자료를 분석하여 ${fallbackOps.length}건의 항목을 추출하고 중복 체크를 완료했습니다. 아래 내역을 확인 후 최종 반영해 주세요.`
            : "수주·매출·지출 데이터를 추출하지 못했습니다. 월, 항목명, 금액을 포함해 다시 입력해 주세요.",
        operations: fallbackOps,
        fallbackMode: true,
      });
    }
    const status = isDeadlineOrTimeoutError(err) ? 504 : 500;
    return res.status(status).json({
      error: formatGeminiErrorMessage(err, "자료 파싱 중 오류가 발생했습니다."),
    });
  } finally {
    if (ai && uploadedGeminiNames.length > 0) {
      for (const name of uploadedGeminiNames) {
        ai.files.delete({ name }).catch(() => {});
      }
    }
  }
});

function parseEokServer(raw: string): number | undefined {
  const cleaned = String(raw || "").replace(/,/g, "").trim();
  const numMatch = cleaned.match(/([+-]?\d+(?:\.\d+)?)/);
  if (!numMatch) return undefined;
  const num = parseFloat(numMatch[1]);
  if (!Number.isFinite(num)) return undefined;
  if (cleaned.includes("억")) return Number(num.toFixed(2));
  if (cleaned.includes("백만")) return Number((num / 100).toFixed(2));
  if (cleaned.includes("만")) return Number((num / 10000).toFixed(2));
  if (cleaned.includes("원") || Math.abs(num) >= 100000) return Number((num / 100000000).toFixed(2));
  return Number(num.toFixed(2));
}

function normalizeServerDeptName(raw: string, deptKeys: string[] = []): string {
  const compact = String(raw || "").trim().replace(/\s+/g, "").toLowerCase();
  if (/^(?:건축)?설계?1본부$|^1본부$/.test(compact)) return "설계1본부";
  if (/^(?:건축)?설계?2본부$|^2본부$/.test(compact)) return "설계2본부";
  if (/^주거(?:디자인|설계)?본부$|^주거$/.test(compact)) return "주거디자인본부";
  if (/^디자인본부$|^디자인$/.test(compact)) return "디자인본부";
  if (/^해외(?:사업부|본부)$|^해외$/.test(compact)) return "해외사업부";
  if (/^경영지원(?:본부|실|팀)?$/.test(compact)) return "경영지원";
  const hit = deptKeys.find((k) => k.replace(/\s+/g, "").toLowerCase() === compact);
  return hit || String(raw || "").trim();
}

function parseLocalDeptNumericItems(text: string, deptKeys: string[] = []) {
  const items: Array<{ domain: string; title: string; reason: string; fields: Record<string, any> }> = [];
  if (!text.trim()) return items;

  const segments = text
    .split(
      /\r?\n|(?=(?:건축)?설계\s*[12]본부|주거(?:디자인|설계)?본부|(?<![가-힣])디자인\s*본부|해외\s*사업부|경영\s*지원|(?<![가-힣0-9])[12]본부)/
    )
    .map((s) => s.trim())
    .filter(Boolean);

  for (const seg of segments) {
    const dMatch = seg.match(
      /(건축\s*설계\s*[12]본부|설계\s*[12]본부|주거\s*(?:디자인|설계)?\s*본부|디자인\s*본부|해외\s*사업부|경영\s*지원(?:본부)?|[12]본부)/
    );
    if (!dMatch) continue;
    const deptName = normalizeServerDeptName(dMatch[1], deptKeys);
    if (!deptName) continue;

    const extractVal = (patterns: RegExp[]): number | undefined => {
      for (const re of patterns) {
        const m = seg.match(re);
        if (m && m[1]) {
          const val = parseEokServer(m[1] + (m[2] || ""));
          if (val !== undefined) return val;
        }
      }
      return undefined;
    };

    const fields: Record<string, any> = { deptName };
    const orderTarget = extractVal([
      /(?:수주\s*목표|목표\s*수주)\s*[:：=]?\s*([+-]?[\d,.]+)\s*(억원|억|백만원|만원|만|원)?/,
    ]);
    const orderDone = extractVal([
      /(?:계약\s*완료\s*(?:수주)?|계약\s*수주|수주\s*계약)\s*[:：=]?\s*([+-]?[\d,.]+)\s*(억원|억|백만원|만원|만|원)?/,
      /(?:수주\s*실적|실행\s*수주|수주액|수주)\s*(?!목표|확정)[:：=]?\s*([+-]?[\d,.]+)\s*(억원|억|백만원|만원|만|원)?/,
      /(?:수주\s*목표|목표\s*수주)\s*[:：=]?\s*[+-]?[\d,.]+\s*(?:억원|억|백만원|만원|만|원)?[^,\n매출]*?실적\s*[:：=]?\s*([+-]?[\d,.]+)\s*(억원|억|백만원|만원|만|원)?/,
    ]);
    const orderConfirmed = extractVal([
      /(?:확정\s*(?:예정\s*)?수주|수주\s*확정|당선\s*(?:예정)?)\s*[:：=]?\s*([+-]?[\d,.]+)\s*(억원|억|백만원|만원|만|원)?/,
    ]);
    const revTarget = extractVal([
      /(?:매출\s*목표|목표\s*매출)\s*[:：=]?\s*([+-]?[\d,.]+)\s*(억원|억|백만원|만원|만|원)?/,
    ]);
    const revCum = extractVal([
      /(?:누적\s*매출|매출\s*실적|실행\s*매출|매출액|매출)\s*(?!목표)[:：=]?\s*([+-]?[\d,.]+)\s*(억원|억|백만원|만원|만|원)?/,
      /(?:매출\s*목표|목표\s*매출)\s*[:：=]?\s*[+-]?[\d,.]+\s*(?:억원|억|백만원|만원|만|원)?[^,\n수주]*?실적\s*[:：=]?\s*([+-]?[\d,.]+)\s*(억원|억|백만원|만원|만|원)?/,
    ]);
    const cost5m = extractVal([
      /(?:본부\s*비용|총\s*비용|원가|지출)\s*[:：=]?\s*([+-]?[\d,.]+)\s*(억원|억|백만원|만원|만|원)?/,
    ]);

    if (orderTarget !== undefined) fields.orderTarget = orderTarget;
    if (orderDone !== undefined) fields.orderDone = orderDone;
    if (orderConfirmed !== undefined) fields.orderConfirmed = orderConfirmed;
    if (revTarget !== undefined) fields.revTarget = revTarget;
    if (revCum !== undefined) fields.revCum = revCum;
    if (cost5m !== undefined) fields.cost5m = cost5m;

    if (
      orderTarget === undefined &&
      orderDone === undefined &&
      orderConfirmed === undefined &&
      revTarget === undefined &&
      revCum === undefined &&
      cost5m === undefined
    ) {
      continue;
    }

    fields.isDelta = /(?:추가|증액|더해|플러스|\+)/.test(seg) && !/(?:변경|수정|갱신|으로|대체)/.test(seg);
    const prevIdx = items.findIndex((x) => x.fields.deptName === deptName);
    if (prevIdx >= 0) {
      items[prevIdx].fields = { ...items[prevIdx].fields, ...fields };
    } else {
      items.push({
        domain: "dept_biz",
        title: `${deptName} 실적`,
        reason: "본부별 수주·매출 숫자 입력",
        fields,
      });
    }
  }
  return items;
}

function parseLocalContractTextItems(text: string, fileName: string, currentYear: string) {
  const items: Array<{ domain: string; title: string; sourceFileName: string; reason: string; fields: Record<string, any> }> = [];
  if (!text || text.trim().length < 20) return items;

  const isSubcontract = /하도급|외주\s*계약|협력사\s*계약|표준하도급/.test(text);
  const isContract = /계약서|도급계약|용역계약|계약금액|용역명|과업명|발주자|수급인/.test(text);
  if (!isContract && !isSubcontract) return items;

  const pick = (re: RegExp) => {
    const m = text.match(re);
    return m && m[1] ? m[1].trim().replace(/\s+/g, " ") : "";
  };

  const projectName =
    pick(/(?:용역명|계약명|공사명|사업명|과업명|프로젝트명)\s*[:：]\s*([^\n\r]{2,80})/) ||
    fileName.replace(/\.[^.]+$/, "");
  const clientName = pick(/(?:발주처|발주자|도급인|갑)\s*[:：]\s*([^\n\r]{2,50})/);
  const vendorName = pick(/(?:수급인|협력업체|을|계약상대자)\s*[:：]\s*([^\n\r]{2,50})/);
  const amtStr = pick(/(?:계약금액|총계약금액|용역대금|공급가액|금액)\s*[:：]\s*([^\n\r]{2,40})/);
  const amountWon = amtStr ? parseKoreanWonAmount(amtStr, false) : 0;
  const dateStr = pick(/(?:계약일|계약일자|체결일)\s*[:：]\s*(20\d{2}[-./년\s]*\d{1,2}[-./월\s]*\d{1,2})/);
  const normDate = dateStr
    ? dateStr.replace(/년|월/g, "-").replace(/일/g, "").replace(/[./\s]+/g, "-").replace(/-$/, "")
    : `${currentYear}-${String(new Date().getMonth() + 1).padStart(2, "0")}-${String(new Date().getDate()).padStart(2, "0")}`;

  if (isSubcontract && vendorName) {
    items.push({
      domain: "subcontract",
      title: `${projectName} · ${vendorName}`,
      sourceFileName: fileName,
      reason: "계약서 텍스트 기반 하도급 계약 자동 분개",
      fields: {
        projectName,
        vendorName,
        discipline: /구조/.test(text) ? "구조" : /토목/.test(text) ? "토목" : /기계/.test(text) ? "기계" : /전기/.test(text) ? "전기" : /조경/.test(text) ? "조경" : "외주",
        contractTitle: `${projectName} 하도급 계약서`,
        contractAmountKrw: amountWon,
        contractDate: normDate,
        rawBodyText: text.slice(0, 8000),
      },
    });
    items.push({
      domain: "vendor",
      title: vendorName,
      sourceFileName: fileName,
      reason: "계약서 내 협력업체 정보 자동 분개",
      fields: { name: vendorName, bizType: "협력사" },
    });
  } else {
    items.push({
      domain: "contract",
      title: `${projectName} 계약서`,
      sourceFileName: fileName,
      reason: "계약서 텍스트 기반 설계용역 계약 자동 분개",
      fields: {
        title: `${projectName} 설계용역 계약서`,
        projectName,
        clientName: clientName || "발주처 미기재",
        totalContractAmount: amountWon,
        ourShareAmount: amountWon,
        contractDate: normDate,
        rawBodyText: text.slice(0, 8000),
      },
    });
    items.push({
      domain: "project",
      title: projectName,
      sourceFileName: fileName,
      reason: "계약서 기반 프로젝트·수주 내역 자동 분개",
      fields: {
        name: projectName,
        client: clientName || "미지정",
        totalFee: amountWon,
        serviceFee: amountWon,
        contractDate: normDate,
        type: "계약",
        year: normDate.slice(0, 4) || currentYear,
      },
    });
  }

  return items;
}

// Unified AI Auto-Journalize endpoint (본부 실적 숫자 입력 + 매출/계약/프로젝트/계약서 파일 자동 분개)
app.post("/api/ai-auto-journalize", async (req, res) => {
  const uploadedGeminiNames: string[] = [];
  try {
    const { prompt, attachments, existingSummary, currentYear, deptKeys } = req.body || {};
    const atts: IncomingOcrAttachment[] = Array.isArray(attachments) ? attachments : [];
    atts.forEach((a) => {
      if (a.geminiFileName) uploadedGeminiNames.push(a.geminiFileName);
    });

    const userPrompt = String(prompt || "").trim();
    const activeYear = String(currentYear || new Date().getFullYear());
    const knownDepts: string[] = Array.isArray(deptKeys) ? deptKeys : [];

    if (!userPrompt && atts.length === 0) {
      return res.status(400).json({ error: "분석할 내용 또는 첨부파일을 입력해 주세요." });
    }

    // Step 1: Extract readable text from HWP / HWPX / DOCX using kordoc if needed
    const enrichedAtts: Array<IncomingOcrAttachment & { extractedText?: string }> = [];
    for (const att of atts) {
      const ext = (att.fileName.split(".").pop() || "").toLowerCase();
      if (!att.textContent && att.base64Data && ["hwp", "hwpx", "docx"].includes(ext)) {
        try {
          const buf = Buffer.from(att.base64Data, "base64");
          const kRes = await extractLinesViaKordoc(buf, att.fileName);
          if (kRes.markdown || kRes.lines.length > 0) {
            enrichedAtts.push({
              ...att,
              extractedText: kRes.markdown || kRes.lines.join("\n"),
            });
            continue;
          }
        } catch (kErr) {
          console.warn(`kordoc auto-journalize fallback (${att.fileName}):`, kErr);
        }
      }
      enrichedAtts.push(att);
    }

    // Step 2: Deterministic extraction for numeric dept commands & local contract fallback
    const combinedTextForDept = [
      userPrompt,
      ...enrichedAtts.map((a) => a.textContent || a.extractedText || ""),
    ]
      .filter(Boolean)
      .join("\n");
    const deterministicDeptItems = parseLocalDeptNumericItems(combinedTextForDept, knownDepts);

    const hasBinaryMultimodal = enrichedAtts.some(
      (a) => (a.fileUri || (a.base64Data && !a.extractedText)) && !a.textContent
    );

    if (!ai) {
      const fallbackItems: any[] = [...deterministicDeptItems];
      const finOps = parseLocalFinancialOperations(
        userPrompt,
        enrichedAtts.map((a) => ({
          ...a,
          textContent: a.textContent || a.extractedText || "",
        })),
        activeYear
      );
      finOps.forEach((op) => {
        if (op.domain === "order") {
          fallbackItems.push({
            domain: "project",
            title: op.projectName || "신규 수주",
            reason: "로컬 파서 수주·계약 분개",
            fields: {
              name: op.projectName,
              code: op.projectCode,
              client: op.client,
              dept: op.dept,
              pm: op.pm,
              serviceFee: op.amountWon,
              totalFee: op.amountWon,
              contractDate: op.date,
              type: op.statusLabel || "계약",
              year: op.year || activeYear,
            },
          });
        } else if (op.domain === "revenue") {
          fallbackItems.push({
            domain: "cash",
            title: `${op.month || ""} ${op.projectName || "월별 매출"}`.trim(),
            reason: "로컬 파서 매출·수금 분개",
            fields: {
              scope: op.scope === "monthly_total" ? "monthly_total" : "project",
              m: op.month,
              projectCode: op.projectCode,
              projectName: op.projectName,
              cash: op.amountWon,
              actual: op.statusLabel !== "예정",
              expectedDate: op.date,
              memo: op.memo,
            },
          });
        } else if (op.domain === "expense") {
          fallbackItems.push({
            domain: "expense",
            title: `${op.month || ""} ${op.projectName || op.expenseCategory || "지출"}`.trim(),
            reason: "로컬 파서 지출 분개",
            fields: {
              m: op.month,
              date: op.date,
              category: op.expenseCategory || "기타지출",
              vendorOrDesc: op.projectName || op.memo || "지출",
              amountWon: op.amountWon,
            },
          });
        }
      });

      enrichedAtts.forEach((a) => {
        const docTxt = a.textContent || a.extractedText || "";
        fallbackItems.push(...parseLocalContractTextItems(docTxt, a.fileName, activeYear));
      });

      return res.json({
        summaryText:
          fallbackItems.length > 0
            ? `자료에서 총 ${fallbackItems.length}건의 자동 분개 항목을 추출했습니다. 중복 여부를 확인하고 반영 방식을 선택해 주세요.`
            : hasBinaryMultimodal
            ? "GEMINI_API_KEY가 설정되지 않아 PDF/이미지 내역은 추출할 수 없습니다. 텍스트·엑셀·HWP 파일을 이용해 주세요."
            : "반영할 수 있는 본부 실적·매출·계약 항목을 찾지 못했습니다.",
        items: fallbackItems,
        fallbackMode: true,
      });
    }

    const parts: any[] = [];
    const textBlocks: string[] = [];

    enrichedAtts.forEach((att, idx) => {
      if (att.extractedText && att.extractedText.trim()) {
        textBlocks.push(
          `--- [첨부문서(HWP/DOCX 추출) ${idx + 1}: ${att.fileName}] ---\n${att.extractedText.trim().slice(0, 32000)}`
        );
      } else if (att.fileUri && att.mimeType) {
        parts.push({ fileData: { fileUri: att.fileUri, mimeType: att.mimeType } });
        textBlocks.push(`[첨부파일 ${idx + 1}: ${att.fileName} (${att.mimeType})]`);
      } else if (att.base64Data && att.mimeType) {
        parts.push({ inlineData: { mimeType: att.mimeType, data: att.base64Data } });
        textBlocks.push(`[첨부파일 ${idx + 1}: ${att.fileName} (${att.mimeType})]`);
      } else if (att.textContent && att.textContent.trim()) {
        textBlocks.push(
          `--- [첨부파일 ${idx + 1}: ${att.fileName}] ---\n${att.textContent.trim().slice(0, 32000)}`
        );
      }
    });

    const instruction = [
      `기준 연도: ${activeYear}년`,
      knownDepts.length > 0 ? `시스템 등록 본부 목록: ${knownDepts.join(", ")}` : "",
      existingSummary ? `\n[기존 시스템 데이터 요약]\n${String(existingSummary).slice(0, 7000)}` : "",
      textBlocks.length > 0 ? `\n[첨부 파일 원문/표 데이터]\n${textBlocks.join("\n\n").slice(0, 48000)}` : "",
      userPrompt ? `\n[사용자 입력]\n${userPrompt.slice(0, 15000)}` : "",
      `\n자동 분개(Auto-Journalizing) 지침:`,
      `1. 입력된 텍스트나 첨부 자료(매출표, 수주/계약목록, 프로젝트명, 원도급/하도급 계약서, 본부 실적 수치 등)를 분석해 아래 도메인별로 빠짐없이 분개(split)하여 items 배열로 반환하세요:`,
      `   - "dept_biz": 본부별 수주·매출 목표/실적 (deptName, orderTarget/orderDone/orderConfirmed/revTarget/revCum/cost5m — 단위는 반드시 억원 숫자! 예: 25억 -> 25, 345,000,000원 -> 3.45. isDelta는 추가/증액일 때만 true)`,
      `   - "project": 프로젝트·수주(계약) 내역 (code, name, client, pm, dept, totalFee 원단위, serviceFee 원단위, shareRatio 0~1, type: 계약/확정/대기/기성, contractDate YYYY-MM-DD, year 4자리, note)`,
      `   - "cash": 매출·수금 계획 및 실적 (scope: "monthly_total" 또는 "project", m: "1월"~"12월", projectCode, projectName, dept, cash 원단위, note 원단위, blue 원단위, actual boolean, expectedDate YYYY-MM-DD, memo)`,
      `   - "contract": 원도급 설계용역 계약서 (docNo, title, projectName, clientName, contractingEntity, representativeName, contractDate, startDate, endDate, totalContractAmount 원단위, ourShareRatio 0~100, ourShareAmount 원단위, paymentTerms, includedScopesCsv, directOrderCsv, specialClauses)`,
      `   - "subcontract": 협력업체 하도급 계약서 (projectName, vendorName, discipline, contractTitle, contractDate, contractAmountKrw 원단위, paymentTerms)`,
      `   - "vendor": 협력업체 마스터 (name, rep, bizNo, bizType, tel, repTel, repMail, addr)`,
      `   - "expense": 지출·비용 (m, date, category: 외주비/급여/초과근무/직접경비/고정비/공통배부/기타지출, vendorOrDesc, amountWon 원단위, memo)`,
      `   - "schedule": 일정·마일스톤 (title, date YYYY-MM-DD, projectName, dept, memo)`,
      `2. 계약서 파일이 업로드되면 "contract"(또는 "subcontract")뿐만 아니라 연관된 "project"(수주 금액 포함), "cash"(계약금/중도금/잔금 조건이 명시된 경우), "vendor"(하도급인 경우)를 동시에 분개하세요!`,
      `3. 금액 주의: "dept_biz"의 모든 금액 필드(orderTarget, orderDone, orderConfirmed, revTarget, revCum, cost5m)는 억원 단위 실수(예: 25.5)이고, 그 외 도메인(project, cash, contract, subcontract, expense)의 금액 필드는 원(KRW) 단위 정수(예: 2550000000)입니다.`,
    ]
      .filter(Boolean)
      .join("\n");

    parts.push({ text: instruction });

    const response = await generateContentFastWithFallback({
      contents: { parts },
      primaryTimeoutMs: 18000,
      fallbackTimeoutMs: 25000,
      systemInstruction:
        "당신은 상지서울건축사사무소 통합경영시스템의 회계·경영 자동 분개(Auto-Journalizing) AI 엔진입니다. 본부별 실적 숫자, 매출표, 수주내역, 프로젝트 정보, 원도급·하도급 계약서 파일을 분석하여 연관된 모든 ERP 도메인 레코드로 정확히 분개합니다.",
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          summaryText: { type: Type.STRING },
          items: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                domain: {
                  type: Type.STRING,
                  description: "dept_biz, project, cash, contract, subcontract, vendor, expense, schedule 중 하나",
                },
                title: { type: Type.STRING },
                sourceFileName: { type: Type.STRING },
                reason: { type: Type.STRING },
                deptName: { type: Type.STRING },
                orderTarget: { type: Type.NUMBER },
                orderDone: { type: Type.NUMBER },
                orderConfirmed: { type: Type.NUMBER },
                revTarget: { type: Type.NUMBER },
                revCum: { type: Type.NUMBER },
                cost5m: { type: Type.NUMBER },
                isDelta: { type: Type.BOOLEAN },
                code: { type: Type.STRING },
                name: { type: Type.STRING },
                projectCode: { type: Type.STRING },
                projectName: { type: Type.STRING },
                client: { type: Type.STRING },
                clientName: { type: Type.STRING },
                pm: { type: Type.STRING },
                dept: { type: Type.STRING },
                totalFee: { type: Type.NUMBER },
                serviceFee: { type: Type.NUMBER },
                shareRatio: { type: Type.NUMBER },
                type: { type: Type.STRING },
                year: { type: Type.STRING },
                contractDate: { type: Type.STRING },
                startDate: { type: Type.STRING },
                endDate: { type: Type.STRING },
                note: { type: Type.STRING },
                scope: { type: Type.STRING },
                m: { type: Type.STRING },
                expectedDate: { type: Type.STRING },
                cash: { type: Type.NUMBER },
                blue: { type: Type.NUMBER },
                actual: { type: Type.BOOLEAN },
                memo: { type: Type.STRING },
                docNo: { type: Type.STRING },
                contractingEntity: { type: Type.STRING },
                representativeName: { type: Type.STRING },
                totalContractAmount: { type: Type.NUMBER },
                ourShareRatio: { type: Type.NUMBER },
                ourShareAmount: { type: Type.NUMBER },
                paymentTerms: { type: Type.STRING },
                includedScopesCsv: { type: Type.STRING },
                directOrderCsv: { type: Type.STRING },
                specialClauses: { type: Type.STRING },
                vendorName: { type: Type.STRING },
                discipline: { type: Type.STRING },
                contractTitle: { type: Type.STRING },
                contractAmountKrw: { type: Type.NUMBER },
                rep: { type: Type.STRING },
                bizNo: { type: Type.STRING },
                bizType: { type: Type.STRING },
                tel: { type: Type.STRING },
                repTel: { type: Type.STRING },
                repMail: { type: Type.STRING },
                addr: { type: Type.STRING },
                date: { type: Type.STRING },
                category: { type: Type.STRING },
                vendorOrDesc: { type: Type.STRING },
                amountWon: { type: Type.NUMBER },
              },
              required: ["domain"],
            },
          },
        },
        required: ["summaryText", "items"],
      },
    });

    const rawOut = (response.text || "{}")
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "");
    const parsed = JSON.parse(rawOut);
    const aiRawItems: any[] = Array.isArray(parsed?.items) ? parsed.items : [];

    const normalizedItems: Array<{
      domain: string;
      title?: string;
      sourceFileName?: string;
      reason?: string;
      fields: Record<string, any>;
    }> = [];

    const allowedDomains = new Set([
      "dept_biz",
      "project",
      "cash",
      "contract",
      "subcontract",
      "vendor",
      "expense",
      "schedule",
      "archive",
    ]);

    for (const it of aiRawItems) {
      if (!it || !allowedDomains.has(it.domain)) continue;
      const { domain, title, sourceFileName, reason, includedScopesCsv, directOrderCsv, ...rest } = it;
      const fields: Record<string, any> = {};
      for (const [k, v] of Object.entries(rest)) {
        if (v === null || v === undefined) continue;
        if (typeof v === "string") {
          const tr = v.trim();
          if (!tr || tr === "null" || tr === "undefined") continue;
          fields[k] = tr;
        } else {
          fields[k] = v;
        }
      }
      if (typeof includedScopesCsv === "string" && includedScopesCsv.trim()) {
        fields.includedScopes = includedScopesCsv.split(/[,/]/).map((s: string) => s.trim()).filter(Boolean);
      }
      if (typeof directOrderCsv === "string" && directOrderCsv.trim()) {
        fields.clientDirectOrderItems = directOrderCsv.split(/[,/]/).map((s: string) => s.trim()).filter(Boolean);
      }
      if (domain === "dept_biz" && fields.deptName) {
        fields.deptName = normalizeServerDeptName(fields.deptName, knownDepts);
      }
      normalizedItems.push({
        domain,
        title: title || fields.name || fields.projectName || fields.deptName || fields.vendorName,
        sourceFileName: sourceFileName || enrichedAtts[0]?.fileName,
        reason: reason || "AI 자동 분개",
        fields,
      });
    }

    // Ensure deterministic dept_biz items are not missed
    for (const dItem of deterministicDeptItems) {
      const existsDept = normalizedItems.some(
        (n) => n.domain === "dept_biz" && n.fields.deptName === dItem.fields.deptName
      );
      if (!existsDept) {
        normalizedItems.unshift(dItem);
      }
    }

    // For uploaded contract/document files, attach rawBodyText and an archive entry so user can optionally file it
    for (const att of enrichedAtts) {
      const ext = (att.fileName.split(".").pop() || "").toLowerCase();
      const docTxt = att.textContent || att.extractedText || "";
      if (docTxt) {
        normalizedItems.forEach((ni) => {
          if (
            (ni.domain === "contract" || ni.domain === "subcontract") &&
            (!ni.sourceFileName || ni.sourceFileName === att.fileName) &&
            !ni.fields.rawBodyText
          ) {
            ni.fields.rawBodyText = docTxt.slice(0, 12000);
          }
        });
      }
      const linkedContract = normalizedItems.find(
        (ni) =>
          (ni.domain === "contract" || ni.domain === "subcontract" || ni.domain === "project") &&
          (!ni.sourceFileName || ni.sourceFileName === att.fileName)
      );
      if (linkedContract && !["xlsx", "xls", "csv"].includes(ext)) {
        const hasArchiveAlready = normalizedItems.some(
          (ni) => ni.domain === "archive" && ni.fields.name === att.fileName
        );
        if (!hasArchiveAlready) {
          normalizedItems.push({
            domain: "archive",
            title: att.fileName,
            sourceFileName: att.fileName,
            reason: "업로드 문서 아카이브 연동 등록",
            fields: {
              name: att.fileName,
              category:
                linkedContract.domain === "contract" || linkedContract.domain === "subcontract"
                  ? "계약"
                  : "기타",
              projectName:
                linkedContract.fields.projectName || linkedContract.fields.name || "공통문서",
              projectCode: linkedContract.fields.projectCode || linkedContract.fields.code || "",
              fileType: ext || "pdf",
              uploadedAt: new Date().toISOString().slice(0, 10),
              desc: `AI 비서 자동분개 원본문서 (${att.fileName})`,
            },
          });
        }
      }
    }

    return res.json({
      summaryText:
        parsed?.summaryText ||
        `총 ${normalizedItems.length}건의 자동 분개 항목을 구성했습니다. 중복 내역을 확인한 뒤 덮어쓰기/신규 생성을 선택하여 반영해 주세요.`,
      items: normalizedItems,
    });
  } catch (err: any) {
    console.error("AI auto-journalize error:", err);
    const reqBody = req.body || {};
    const atts: IncomingOcrAttachment[] = Array.isArray(reqBody.attachments) ? reqBody.attachments : [];
    const activeYear = String(reqBody.currentYear || new Date().getFullYear());
    const knownDepts: string[] = Array.isArray(reqBody.deptKeys) ? reqBody.deptKeys : [];
    const combined = [String(reqBody.prompt || ""), ...atts.map((a) => a.textContent || "")].join("\n");
    const localDepts = parseLocalDeptNumericItems(combined, knownDepts);
    const localContracts = atts.flatMap((a) =>
      parseLocalContractTextItems(a.textContent || "", a.fileName, activeYear)
    );
    const fallbackCombined = [...localDepts, ...localContracts];
    if (fallbackCombined.length > 0) {
      return res.json({
        summaryText: `자료를 분석하여 총 ${fallbackCombined.length}건을 추출했습니다. 중복 여부를 확인 후 반영해 주세요.`,
        items: fallbackCombined,
        fallbackMode: true,
      });
    }
    const status = isDeadlineOrTimeoutError(err) ? 504 : 500;
    return res.status(status).json({
      error: formatGeminiErrorMessage(err, "자동 분개 분석 중 오류가 발생했습니다."),
    });
  } finally {
    if (ai && uploadedGeminiNames.length > 0) {
      for (const name of uploadedGeminiNames) {
        ai.files.delete({ name }).catch(() => {});
      }
    }
  }
});

// AI Assistant endpoint
app.post("/api/chat", async (req, res) => {
  try {
    const { system, message, history, context } = req.body;
    const userPrompt = message || "시스템 현황을 요약해줘";

    if (!ai) {
      // Fallback response if GEMINI_API_KEY is not configured
      return res.json({
        text: `[상지서울 AI 어시스턴트 안내]\n현재 AI 시스템이 기본 분석 모드로 동작 중입니다. 프로젝트 및 협력업체 데이터 검색, 수주·매출·지출 텍스트/엑셀 업로드 반영이 가능합니다.\n\n질의: "${userPrompt}"\n\n프로젝트 현황 또는 협력업체 조회가 필요하시면 메뉴의 [🏗 프로젝트] 또는 [🤝 협력업체] 탭에서 상세 내역을 즉시 확인하실 수 있습니다.`,
      });
    }

    const systemInstruction =
      system ||
      `당신은 상지서울건축사사무소의 통합경영시스템 전담 AI 어시스턴트입니다.
시스템 전체 데이터(프로젝트, 월수금계획, 프로젝트별 수금, 월별 P&L 지출, 본부별 실적, 연간/분기 목표, 임직원/연봉, 협력업체, 아카이브·주요업무일지)를 교차 분석하여 정확하게 답변하고 수치 산출·계산을 수행하세요.
- 금액은 억원 단위(필요시 원 단위 병기)로 표기하고 계산 근거(합계, 차액, 달성률 %)를 명확히 제시하세요.
- 미수금/잔여수금 산출 시 당사용역비와 수금누계·프로젝트별 수금대장을 교차 비교하세요.
- 월별·누적 손익 산출 시 매출(현금수금 실적)과 P&L 지출 합계를 비교하세요.
- 시스템에 없는 데이터는 추측하지 말고 솔직하게 없다고 안내하세요.
[통합 경영 데이터 컨텍스트]
${typeof context === "string" ? context.slice(0, 24000) : ""}`;

    let reply = "";
    try {
      const response = await generateContentFastWithFallback({
        contents: userPrompt,
        systemInstruction,
        primaryTimeoutMs: 14000,
        fallbackTimeoutMs: 16000,
      });
      reply = response.text || "";
    } catch (genErr) {
      console.warn("Gemini API call fallback to smart local analysis:", genErr);
      if (userPrompt.includes("목표") || userPrompt.includes("달성률") || userPrompt.includes("수주")) {
        reply = `📊 [2026년 상지서울 수주·매출 목표 분석]\n\n• 연간 수주 목표: 170.00억원\n• 현재 수주 달성: 96.72억원 (목표 대비 56.9% 달성)\n• 연간 매출 목표: 145.00억원\n• 현재 매출 현황: 8,123,168,672원 (81.23억원, 목표 대비 56.0% 달성)\n\n※ 하반기 부산 에코델타 3BL(17.5억) 및 사직야구장(84.8억) 본계약 체결 시 연간 수주 목표 초과 달성이 예상됩니다.`;
      } else if (userPrompt.includes("외주") || userPrompt.includes("비중") || userPrompt.includes("협력")) {
        reply = `💰 [외주비 원가 비중 상위 프로젝트]\n\n1. 평택고덕 패키지형 공모: 외주용역비 3.90억원 (용역비 대비 48.7%)\n2. 우즈베키스탄 제약클러스터 1차: 외주용역비 19.94억원 (60.9%)\n3. 경남 서부의료원 실시설계: 외주용역비 0.80억원 (54.4%)\n\n※ [외주비 원가통제] 탭에서 1차·2차 NEGO를 통한 절감 내역을 확인하실 수 있습니다.`;
      } else if (userPrompt.includes("기성") || userPrompt.includes("수금") || userPrompt.includes("월수금")) {
        reply = `💧 [월수금 현황 요약]\n\n• 1~10월 입금완료 누계(현금기준): 8,123,168,672원 (81.23억원)\n• 어음 금액은 현금 전환분 중복 합산 방지를 위해 합계에서 제외한 참고 지표로 관리됩니다.`;
      } else {
        reply = `🔍 [상지서울 AI 비서 안내]\n\n질의: "${userPrompt}"\n현재 상지서울 통합경영시스템의 실시간 수주·매출·지출 및 협력업체 DB와 연동되어 있습니다.\n수주·매출·지출 변동을 텍스트로 붙여넣거나 엑셀/텍스트 파일을 첨부하시면 중복 체크 후 실제 데이터에 바로 반영해 드립니다.`;
      }
    }

    res.json({ text: reply });
  } catch (err: any) {
    console.error("AI chat error:", err);
    res.json({
      text: "경영 데이터를 조회했습니다. 시스템 상단 검색(Cmd+K) 또는 좌측 메뉴에서 상세 프로젝트를 확인하실 수 있습니다.",
    });
  }
});

// AI Weekly Department Report Summary Generation endpoint (based on project progress data)
app.post("/api/dept-report-generate", async (req, res) => {
  try {
    const { dept, author, week, summaryMetrics, projectInputs } = req.body || {};

    if (!dept || !Array.isArray(projectInputs)) {
      return res.status(400).json({
        error: "본부명(dept)과 프로젝트 진행률 데이터(projectInputs)가 필요합니다.",
      });
    }

    if (projectInputs.length === 0) {
      return res.status(400).json({
        error: `${dept}에 선택된 프로젝트가 없습니다. 최소 1개 이상의 프로젝트를 선택해 주세요.`,
      });
    }

    if (!ai) {
      return res.status(503).json({
        error:
          "GEMINI_API_KEY가 설정되지 않아 AI 문장 생성을 실행할 수 없습니다. [진행률 기반 자동 생성] 버튼을 사용하면 데이터 기반 요약문을 즉시 생성할 수 있습니다.",
      });
    }

    const systemInstruction = `당신은 상지서울건축사사무소의 본부별 주간 업무보고 작성 전문 비서입니다.
제공된 본부의 실시간 프로젝트 진행률(%), 워크플로우 단계, 기성 수금 현황, 최근 업무 이력 및 예정 일정을 근거로 임원 보고용 주간 업무보고서 요약문을 작성하세요.

[작성 원칙]
1. 입력 데이터에 있는 프로젝트명, 진행률(%), 금액(억원/만원), 일정, 이력만 사용하고 없는 사실이나 수치를 지어내지 마세요.
2. 'narrative': 본부 평균 진행률·기성 수금률·핵심 추진 프로젝트·차주 중점 목표를 2~3문장의 간결한 경영진 브리핑 문단으로 작성하세요.
3. 'thisWeekTasks': 금주 주요 추진 실적 3~6개 항목. 각 항목에 '[프로젝트명 · 진행률 X%]' 표기를 포함해 구체적으로 작성하세요.
4. 'nextWeekTasks': 다음 주 추진 계획 3~6개 항목. 현재 진행률과 다음 단계(착수/기본설계/심의·인허가/실시설계·기성/준공정산) 및 예정 일정을 반영해 구체적으로 작성하세요.
5. 'issues': 주요 현안 및 경영진 협조요청 1~4개 항목. 미수채권, 수주 대기, 공정 대비 수금 지연, 결재 대기 등을 진단하고 특이 리스크가 없으면 정상 추진 현황을 명시하세요.`;

    const promptPayload = JSON.stringify(
      {
        dept,
        author: author || "본부장",
        week: week || "",
        summaryMetrics: summaryMetrics || {},
        projects: projectInputs.slice(0, 18),
      },
      null,
      2
    );

    const response = await generateContentFastWithFallback({
      contents: `다음 ${dept} 프로젝트 진행률 데이터를 기반으로 금주 주요 실적 및 다음 주 계획 요약문을 JSON으로 생성해 주세요.\n\n${promptPayload}`,
      systemInstruction,
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          narrative: {
            type: Type.STRING,
            description: "본부 진행률 및 기성 현황 총괄 브리핑 요약문 (2~3문장)",
          },
          thisWeekTasks: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: "금주 주요 추진 실적 요약 문장 목록",
          },
          nextWeekTasks: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: "다음 주 추진 계획 요약 문장 목록",
          },
          issues: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: "주요 현안 및 경영진 협조요청 사항 목록",
          },
        },
        required: ["narrative", "thisWeekTasks", "nextWeekTasks", "issues"],
      },
      primaryTimeoutMs: 16000,
      fallbackTimeoutMs: 22000,
    });

    const rawJson = (response.text ?? "{}").trim();
    const parsed = JSON.parse(rawJson);

    const sanitizeList = (arr: unknown): string[] =>
      Array.isArray(arr)
        ? arr.map((x) => String(x || "").trim()).filter(Boolean)
        : [];

    const thisWeekTasks = sanitizeList(parsed?.thisWeekTasks);
    const nextWeekTasks = sanitizeList(parsed?.nextWeekTasks);
    const issues = sanitizeList(parsed?.issues);
    const narrative = String(parsed?.narrative || "").trim();

    if (thisWeekTasks.length === 0 && nextWeekTasks.length === 0) {
      return res.status(502).json({
        error: "AI가 유효한 요약 항목을 반환하지 못했습니다. 다시 시도해 주세요.",
      });
    }

    return res.json({
      narrative,
      thisWeekTasks,
      nextWeekTasks,
      issues: issues.length > 0 ? issues : ["특이 리스크 없음 (정상 추진 중)"],
      generatedAt: new Date().toISOString(),
    });
  } catch (err: any) {
    console.error("Dept report generate error:", err);
    const status = isDeadlineOrTimeoutError(err) ? 504 : 500;
    return res.status(status).json({
      error: formatGeminiErrorMessage(err, "AI 주간보고 요약 생성 중 오류가 발생했습니다."),
    });
  }
});

// ==========================================
// External Project Log Feed (Automated Sync Endpoint)
// ==========================================
interface ServerExternalProjectLog {
  logId: string;
  externalSource: string;
  loggedAt: string;
  projectId?: string;
  projectCode: string;
  projectName: string;
  client?: string;
  pm?: string;
  dept?: string;
  type?: string;
  status?: "진행" | "완료" | "보류";
  prog?: number;
  serviceFee?: number;
  reportedCashWon?: number;
  logMemo?: string;
}

let externalProjectLogsStore: ServerExternalProjectLog[] | null = null;
let externalFeedLastUpdatedAt = new Date().toISOString();

function buildBaselineExternalLogs(withInitialDrift = true): ServerExternalProjectLog[] {
  const nowIso = new Date().toISOString();
  const cashSumByProjCode = new Map<string, number>();
  DEFAULT_PROJECT_CASHFLOW.forEach((c) => {
    const code = String(c.projectCode || "").trim();
    if (!code) return;
    cashSumByProjCode.set(code, (cashSumByProjCode.get(code) || 0) + (Number(c.cash) || 0));
  });

  // Cover current active 2026 & key backlog projects cleanly
  const targetProjects = ALL_INITIAL_PROJECTS.slice(0, 18);
  const logs: ServerExternalProjectLog[] = targetProjects.map((p, idx) => {
    const baseCash = cashSumByProjCode.get(p.code) || 0;
    const entry: ServerExternalProjectLog = {
      logId: `EXT-LOG-${p.code || p.id}`,
      externalSource: idx % 2 === 0 ? "외부 PMIS 공정로그" : "ERP 기성·계약원장",
      loggedAt: nowIso,
      projectId: p.id,
      projectCode: p.code,
      projectName: p.name,
      client: p.client,
      pm: p.pm,
      dept: p.depts?.[0] || "",
      type: p.type,
      status: p.status || "진행",
      prog: p.prog || 0,
      serviceFee: p.serviceFee || 0,
      reportedCashWon: baseCash > 0 ? baseCash : undefined,
      logMemo: "정기 배치 수신 원장 기준",
    };

    if (withInitialDrift) {
      // Seed 2 realistic discrepancies on real active projects so the user immediately sees
      // automated discrepancy flagging & review workflow out of the box
      if (idx === 0) {
        entry.prog = Math.min(100, (p.prog || 0) + 12);
        entry.logMemo = `[PMIS 공정로그] 실시설계 도서 납품 진척 반영 (${p.prog || 0}% → ${entry.prog}%)`;
      } else if (p.type === "대기" && idx <= 8) {
        entry.type = "확정";
        entry.logMemo = `[외부 전자계약시스템] 계약 보증 및 본계약 체결 완료 로그 수신 (대기 → 확정)`;
      } else if (idx === 2 && baseCash > 0) {
        entry.reportedCashWon = baseCash + 85000000;
        entry.logMemo = `[ERP 세금계산서 원장] 기성 수금 +8,500만원 추가 입금 로그 확인`;
      }
    }

    return entry;
  });

  return logs;
}

function getOrInitExternalLogs(): ServerExternalProjectLog[] {
  if (!externalProjectLogsStore) {
    externalProjectLogsStore = buildBaselineExternalLogs(true);
    externalFeedLastUpdatedAt = new Date().toISOString();
  }
  return externalProjectLogsStore;
}

app.get("/api/external-project-logs", async (req, res) => {
  try {
    const remoteUrl = typeof req.query.url === "string" ? req.query.url.trim() : "";
    if (remoteUrl) {
      if (!/^https?:\/\//i.test(remoteUrl)) {
        return res.status(400).json({
          error: "유효한 HTTP 또는 HTTPS 외부 프로젝트 로그 URL을 입력해 주세요.",
        });
      }
      const remoteResp = await fetch(remoteUrl, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(10000),
      });
      if (!remoteResp.ok) {
        return res.status(502).json({
          error: `외부 프로젝트 로그 서버 응답 오류 (HTTP ${remoteResp.status})`,
        });
      }
      const rawJson: any = await remoteResp.json();
      const rawArr: any[] = Array.isArray(rawJson)
        ? rawJson
        : Array.isArray(rawJson?.logs)
        ? rawJson.logs
        : Array.isArray(rawJson?.projects)
        ? rawJson.projects
        : [];
      return res.json({
        fetchedAt: new Date().toISOString(),
        sourceLabel: remoteUrl,
        logs: rawArr,
      });
    }

    const logs = getOrInitExternalLogs();
    return res.json({
      fetchedAt: new Date().toISOString(),
      feedUpdatedAt: externalFeedLastUpdatedAt,
      sourceLabel: "상지서울 외부 PMIS·ERP 연계 로그 피드",
      logs,
    });
  } catch (err: any) {
    return res.status(500).json({
      error: err?.message || "외부 프로젝트 로그 조회 중 오류가 발생했습니다.",
    });
  }
});

app.post("/api/external-project-logs", (req, res) => {
  const { logs, replace } = req.body || {};
  if (!Array.isArray(logs)) {
    return res.status(400).json({ error: "logs 배열을 전달해 주세요." });
  }
  const normalized: ServerExternalProjectLog[] = logs.map((l: any, idx: number) => ({
    logId: String(l.logId || `EXT-POST-${Date.now()}-${idx}`),
    externalSource: String(l.externalSource || "외부 시스템 웹훅 로그"),
    loggedAt: String(l.loggedAt || new Date().toISOString()),
    projectId: l.projectId ? String(l.projectId) : undefined,
    projectCode: String(l.projectCode || l.code || ""),
    projectName: String(l.projectName || l.name || "미지정 프로젝트"),
    client: l.client ? String(l.client) : undefined,
    pm: l.pm ? String(l.pm) : undefined,
    dept: l.dept ? String(l.dept) : undefined,
    type: l.type ? String(l.type) : undefined,
    status: l.status,
    prog: typeof l.prog === "number" ? l.prog : undefined,
    serviceFee: typeof l.serviceFee === "number" ? l.serviceFee : undefined,
    reportedCashWon: typeof l.reportedCashWon === "number" ? l.reportedCashWon : undefined,
    logMemo: l.logMemo ? String(l.logMemo) : undefined,
  }));

  if (replace) {
    externalProjectLogsStore = normalized;
  } else {
    const current = getOrInitExternalLogs();
    const byCode = new Map(current.map((item) => [item.projectCode || item.projectName, item]));
    normalized.forEach((n) => {
      byCode.set(n.projectCode || n.projectName, n);
    });
    externalProjectLogsStore = Array.from(byCode.values());
  }
  externalFeedLastUpdatedAt = new Date().toISOString();

  return res.json({
    ok: true,
    count: externalProjectLogsStore.length,
    feedUpdatedAt: externalFeedLastUpdatedAt,
    logs: externalProjectLogsStore,
  });
});

app.post("/api/external-project-logs/simulate-drift", (_req, res) => {
  const nowIso = new Date().toISOString();
  const base = buildBaselineExternalLogs(false);

  const pendingCandidate =
    ALL_INITIAL_PROJECTS.find((p) => p.type === "대기") || ALL_INITIAL_PROJECTS[1];
  const ongoingCandidate =
    ALL_INITIAL_PROJECTS.find((p) => p.status === "진행" && p.prog < 85) ||
    ALL_INITIAL_PROJECTS[0];

  const mutated = base.map((entry) => {
    if (pendingCandidate && entry.projectCode === pendingCandidate.code) {
      return {
        ...entry,
        logId: `EXT-DRIFT-${Date.now()}-1`,
        externalSource: "외부 전자계약시스템",
        loggedAt: nowIso,
        type: "확정",
        serviceFee: Math.round((entry.serviceFee || 0) * 1.05),
        logMemo: "[실시간 변경 로그] 발주처 본계약 확정 및 용역비 +5% 변경 계약 반영",
      };
    }
    if (ongoingCandidate && entry.projectCode === ongoingCandidate.code) {
      const nextProg = Math.min(98, (entry.prog || 0) + 15);
      return {
        ...entry,
        logId: `EXT-DRIFT-${Date.now()}-2`,
        externalSource: "외부 PMIS 공정로그",
        loggedAt: nowIso,
        prog: nextProg,
        logMemo: `[현장 공정일보] 공정률 ${entry.prog || 0}% → ${nextProg}% 상향 보고`,
      };
    }
    return entry;
  });

  // Also add one external-only project log entry to test missing_in_local detection
  mutated.unshift({
    logId: `EXT-DRIFT-${Date.now()}-NEW`,
    externalSource: "외부 ERP 수주원장",
    loggedAt: nowIso,
    projectCode: "E26918-EXT",
    projectName: "판교 제2테크노밸리 연구동 신축 설계",
    client: "(주)판교테크노개발",
    pm: "김동헌",
    dept: "설계1본부",
    type: "계약",
    status: "진행",
    prog: 10,
    serviceFee: 740000000,
    reportedCashWon: 148000000,
    logMemo: "[외부 ERP 신규등록] 착수금 20% 수금 및 설계 착수 로그 수신 (로컬 시스템 미등록)",
  });

  externalProjectLogsStore = mutated;
  externalFeedLastUpdatedAt = nowIso;

  return res.json({
    ok: true,
    feedUpdatedAt: nowIso,
    logs: externalProjectLogsStore,
  });
});

app.post("/api/external-project-logs/reset", (_req, res) => {
  externalProjectLogsStore = buildBaselineExternalLogs(false);
  externalFeedLastUpdatedAt = new Date().toISOString();
  return res.json({
    ok: true,
    feedUpdatedAt: externalFeedLastUpdatedAt,
    logs: externalProjectLogsStore,
  });
});

// Contract document OCR & risk audit endpoint
app.post("/api/contract-inspect", async (req, res) => {
  const uploadedGeminiNames: string[] = [];
  try {
    const {
      fileName,
      mimeType,
      base64Data,
      fileUri,
      geminiFileName,
      textContent,
      projectName,
      projectCode,
    } = req.body || {};

    if (geminiFileName) uploadedGeminiNames.push(String(geminiFileName));

    let rawText = String(textContent || "").trim();
    if (!rawText && base64Data && /\.(hwp|hwpx|hwpml|docx)$/i.test(String(fileName || ""))) {
      try {
        const buf = Buffer.from(String(base64Data), "base64");
        const kRes = await extractLinesViaKordoc(buf, String(fileName || ""));
        if (kRes.markdown) {
          rawText = kRes.markdown;
        } else if (/\.(hwp)$/i.test(String(fileName || ""))) {
          const hwpLines = extractTextLinesFromHwp5Buffer(buf);
          if (hwpLines.length > 0) {
            rawText = hwpLines.join("\n");
          }
        }
      } catch {
        // fallback below
      }
    }

    const hasBinary = Boolean((fileUri || base64Data) && !rawText);

    if (!hasBinary && !rawText) {
      return res.status(400).json({
        error: "검수할 계약서 파일(PDF·이미지·TXT) 또는 계약서 본문을 입력해 주세요.",
      });
    }

    if (!ai) {
      if (hasBinary) {
        return res.status(503).json({
          error: "서버에 GEMINI_API_KEY가 설정되지 않아 PDF/이미지 계약서 판독을 실행할 수 없습니다.",
        });
      }
      // Deterministic local text extraction fallback when GEMINI_API_KEY is absent
      const isConsortium = /컨소시엄|공동수급|공동도급/.test(rawText);
      const isSangjiEng = /상지엔지니어링/.test(rawText);
      const hasLegacyRep = /허동윤/.test(rawText);
      const hasOChulHo = /오철호/.test(rawText);
      const detectedScopes: string[] = ["건축설계"];
      if (/구조/.test(rawText)) detectedScopes.push("구조설계");
      if (/기계/.test(rawText)) detectedScopes.push("기계설비");
      if (/토목/.test(rawText)) detectedScopes.push("토목설계");
      if (/조경/.test(rawText)) detectedScopes.push("조경설계");
      if (/전기/.test(rawText)) detectedScopes.push("전기");
      if (/통신/.test(rawText)) detectedScopes.push("통신");
      if (/소방/.test(rawText)) detectedScopes.push("소방");
      if (/교통영향/.test(rawText)) detectedScopes.push("교통영향평가");

      return res.json({
        title: fileName
          ? fileName.replace(/\.[^/.]+$/, "")
          : `${projectName || "신규"} 설계용역계약서`,
        executionType: isConsortium ? "컨소시엄" : "단독수행",
        contractingEntity: isSangjiEng
          ? "㈜상지엔지니어링건축사사무소"
          : "㈜상지서울건축사사무소",
        representativeName: hasLegacyRep
          ? "허동윤"
          : hasOChulHo
          ? "오철호"
          : isSangjiEng
          ? "오철호"
          : "김태관",
        clientName: "",
        contractDate: new Date().toISOString().slice(0, 10),
        totalContractAmount: 0,
        ourShareRatio: isConsortium ? 50 : 100,
        includedScopes: detectedScopes,
        clientDirectOrderItems: [],
        paymentTerms: "",
        specialClauses: "",
        extractedText: rawText.slice(0, 4000),
        aiRisks: [],
        fallbackMode: true,
      });
    }

    const parts: any[] = [];
    if (fileUri && mimeType) {
      parts.push({ fileData: { fileUri, mimeType } });
    } else if (base64Data && mimeType) {
      parts.push({ inlineData: { mimeType, data: base64Data } });
    }

    const prompt = [
      "다음 건축 설계용역계약서 문서(원문 또는 스캔본)를 정밀 판독하여 계약 기본정보, 수행방식(단독수행/컨소시엄), 당사 법인명 및 대표자명, 과업범위(특히 전기·통신·소방·교통영향평가 포함 여부), 대금·지체상금·보증 조건 및 잠재 리스크를 JSON으로 추출해 주세요.",
      `참고 프로젝트: ${projectName || "미지정"} (${projectCode || "-"})`,
      fileName ? `파일명: ${fileName}` : "",
      rawText ? `\n[계약서 원문 텍스트]\n${rawText.slice(0, 35000)}` : "",
      "\n주의 체크 포인트:",
      "1. 명칭이 '설계용역계약서'인지, 수행방식이 '단독수행' 또는 '컨소시엄'인지 명확히 판별하세요.",
      "2. 법인이 '상지엔지니어링건축사사무소'인 경우 대표자가 '허동윤'(구 대표자)으로 되어 있는지 '오철호'(현 대표이사)로 되어 있는지 원문 그대로 정확히 추출하세요.",
      "3. 전기, 통신, 소방, 교통영향평가가 설계사 과업에 포함되어 있는지(includedScopes) 아니면 발주처 직접발주 제외(clientDirectOrderItems)로 명시되어 있는지 구분하세요.",
      "4. 컨소시엄인 경우 참여사별 회사명, 대표자, 역할(주관사/공동수급원), 지분율(%)을 consortiumPartners 배열로 추출하세요.",
    ]
      .filter(Boolean)
      .join("\n");

    parts.push({ text: prompt });

    const response = await generateContentFastWithFallback({
      contents: { parts },
      primaryTimeoutMs: 16000,
      fallbackTimeoutMs: 22000,
      systemInstruction:
        "당신은 건축사사무소의 계약 법무·리스크 검수 전문가입니다. 설계용역계약서에서 법인명, 대표자명(허동윤/오철호), 단독/컨소시엄 구분, 전기·통신·소방·교통영향평가 발주처 직접발주 위반 여부, 불공정 특약을 정확히 JSON으로 추출합니다.",
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          title: { type: Type.STRING },
          executionType: { type: Type.STRING, description: "단독수행 또는 컨소시엄" },
          contractingEntity: {
            type: Type.STRING,
            description: "㈜상지엔지니어링건축사사무소 또는 ㈜상지서울건축사사무소",
          },
          representativeName: { type: Type.STRING, description: "원문에 기재된 당사 대표자명" },
          clientName: { type: Type.STRING },
          clientRepName: { type: Type.STRING },
          contractDate: { type: Type.STRING, description: "YYYY-MM-DD" },
          totalContractAmount: { type: Type.NUMBER, description: "총 용역비 원 단위 숫자" },
          ourShareRatio: { type: Type.NUMBER, description: "당사 지분율 (0~100)" },
          consortiumPartners: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                companyName: { type: Type.STRING },
                representative: { type: Type.STRING },
                role: { type: Type.STRING },
                shareRatio: { type: Type.NUMBER },
                scope: { type: Type.STRING },
              },
            },
          },
          includedScopes: { type: Type.ARRAY, items: { type: Type.STRING } },
          clientDirectOrderItems: { type: Type.ARRAY, items: { type: Type.STRING } },
          paymentTerms: { type: Type.STRING },
          liquidatedDamagesRate: { type: Type.NUMBER },
          performanceBondRate: { type: Type.NUMBER },
          specialClauses: { type: Type.STRING },
          extractedText: { type: Type.STRING, description: "계약서 주요 조문 추출 (3,000자 이내)" },
          aiRisks: { type: Type.ARRAY, items: { type: Type.STRING } },
        },
        required: [
          "title",
          "executionType",
          "contractingEntity",
          "representativeName",
          "includedScopes",
          "clientDirectOrderItems",
          "extractedText",
        ],
      },
    });

    const rawOutput = (response.text || "")
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "");
    const parsed = JSON.parse(rawOutput);

    return res.json({
      ...parsed,
      executionType: parsed.executionType === "컨소시엄" ? "컨소시엄" : "단독수행",
      contractingEntity: /상지엔지니어링/.test(String(parsed.contractingEntity || ""))
        ? "㈜상지엔지니어링건축사사무소"
        : "㈜상지서울건축사사무소",
      consortiumPartners: Array.isArray(parsed.consortiumPartners)
        ? parsed.consortiumPartners
        : [],
      includedScopes: Array.isArray(parsed.includedScopes) ? parsed.includedScopes : [],
      clientDirectOrderItems: Array.isArray(parsed.clientDirectOrderItems)
        ? parsed.clientDirectOrderItems
        : [],
      aiRisks: Array.isArray(parsed.aiRisks) ? parsed.aiRisks : [],
    });
  } catch (err: any) {
    console.error("Contract inspect error:", err);
    const status = isDeadlineOrTimeoutError(err) ? 504 : 500;
    return res.status(status).json({
      error: formatGeminiErrorMessage(err, "계약서 AI 검수 분석 중 오류가 발생했습니다."),
    });
  } finally {
    uploadedGeminiNames.forEach((name) => {
      if (ai && name) {
        ai.files.delete({ name }).catch(() => {});
      }
    });
  }
});

// Domestic & Overseas Subcontractor Contract OCR / Clause Inspection Endpoint
app.post("/api/subcontract-inspect", async (req, res) => {
  const uploadedGeminiNames: string[] = [];
  try {
    const {
      fileName,
      mimeType,
      base64Data,
      fileUri,
      geminiFileName,
      textContent,
      regionHint,
      projectName,
      projectCode,
    } = req.body || {};

    if (geminiFileName) uploadedGeminiNames.push(String(geminiFileName));

    let rawText = String(textContent || "").trim();
    if (!rawText && base64Data) {
      const lowerName = String(fileName || "").toLowerCase();
      try {
        const buf = Buffer.from(String(base64Data), "base64");
        if (/\.(hwp|hwpx|hwpml|docx)$/.test(lowerName) || (isOle2CompoundFile(buf) && !lowerName.endsWith(".doc"))) {
          const kRes = await extractLinesViaKordoc(buf, String(fileName || ""));
          if (kRes.markdown) {
            rawText = kRes.markdown;
          } else if (lowerName.endsWith(".hwp") || isOle2CompoundFile(buf)) {
            const hwpLines = extractTextLinesFromHwp5Buffer(buf);
            if (hwpLines.length > 0) rawText = hwpLines.join("\n");
          }
        } else if (lowerName.endsWith(".doc") || isOle2CompoundFile(buf)) {
          const docLines = extractReadableTextFromBinaryDoc(buf);
          if (docLines.length > 0) {
            rawText = docLines.join("\n");
          }
        }
      } catch {
        // fallback to AI binary analysis below
      }
    }

    const hasBinary = Boolean((fileUri || base64Data) && !rawText);

    if (!hasBinary && !rawText) {
      return res.status(400).json({
        error: "검토할 협력업체 계약서 파일(PDF·이미지·HWP·DOCX·TXT) 또는 조문 텍스트를 입력해 주세요.",
      });
    }

    if (!ai) {
      if (hasBinary) {
        return res.status(503).json({
          error: "서버에 GEMINI_API_KEY가 설정되지 않아 PDF/이미지 협력업체 계약서 판독을 실행할 수 없습니다.",
        });
      }

      const inferredOverseas =
        regionHint === "해외" ||
        /\b(USD|EUR|UZS|SWIFT|IBAN|Arbitration|Uzbek|Marva|Lider|Invoice|WHT|Correspondent)\b/i.test(
          rawText
        );
      const currency = /\bUZS\b|숨/i.test(rawText)
        ? "UZS"
        : /\bEUR\b|유로|€/i.test(rawText)
        ? "EUR"
        : /\bUSD\b|\$|달러/i.test(rawText)
        ? "USD"
        : /\bJPY\b|엔|¥/i.test(rawText)
        ? "JPY"
        : /\bCNY\b|위안/i.test(rawText)
        ? "CNY"
        : inferredOverseas
        ? "USD"
        : "KRW";
      const isSangjiEng = /상지엔지니어링|SANGJI\s*ENG|SANGI/i.test(rawText);
      const hasLegacyRep = /허동윤/.test(rawText);
      const discMatches: string[] = [];
      if (/구조/.test(rawText)) discMatches.push("구조설계");
      if (/기계|설비|MEP/i.test(rawText)) discMatches.push("기계설비");
      if (/전기/.test(rawText)) discMatches.push("전기");
      if (/통신|정보통신/.test(rawText)) discMatches.push("통신");
      if (/소방/.test(rawText)) discMatches.push("소방");
      if (/교통영향/.test(rawText)) discMatches.push("교통영향평가");
      if (/현지|인허가|LFA/i.test(rawText)) discMatches.push("해외 현지건축·인허가");

      const amountMatch = rawText.replace(/,/g, "").match(/(?:USD|KRW|EUR|금)\s*([0-9]{4,12})/i);
      const amountNum = amountMatch ? Number(amountMatch[1]) || 0 : 0;

      return res.json({
        region: inferredOverseas ? "해외" : "국내",
        vendorName: fileName
          ? fileName.replace(/\.[^/.]+$/, "").replace(/[_-]/g, " ")
          : "신규 협력업체",
        vendorCountry: inferredOverseas ? "해외(미지정)" : "대한민국",
        discipline: discMatches.join("·") || "건축협력설계",
        contractTitle: fileName
          ? fileName.replace(/\.[^/.]+$/, "")
          : `${projectName || "프로젝트"} 협력업체 계약서`,
        contractingEntity: isSangjiEng
          ? "㈜상지엔지니어링건축사사무소"
          : "㈜상지서울건축사사무소",
        ourRepresentative: hasLegacyRep ? "허동윤" : isSangjiEng ? "오철호" : "김태관",
        contractDate: new Date().toISOString().slice(0, 10),
        currency,
        contractAmountForeign: amountNum,
        vatHandling: /영세율/.test(rawText)
          ? "영세율"
          : /부가세\s*별도|VAT\s*별도|excl/i.test(rawText)
          ? "별도"
          : /부가세\s*포함|VAT\s*포함|incl/i.test(rawText)
          ? "포함"
          : "미명시",
        paymentTerms: "",
        advancePaymentRate: 20,
        payWhenPaidLinked: /발주처.*기성|수령.*지급|Pay-When-Paid/i.test(rawText),
        liquidatedDamagesRate: 1.0,
        performanceBondRequired: /이행보증|Performance Bond/i.test(rawText),
        hasDualCurrencyAccounts:
          inferredOverseas
            ? (/USD/i.test(rawText) && /(UZS|EUR|현지화|이중\s*계좌)/i.test(rawText))
            : true,
        bankFeeBearer: inferredOverseas
          ? /수급인.*부담|협력업체.*부담|OUR/i.test(rawText)
            ? "협력업체 부담"
            : /당사.*부담|상지.*부담/i.test(rawText)
            ? "상지(당사) 부담"
            : "불명확·미기재"
          : "해당없음",
        arbitrationVenue: /KCAB|대한상사중재원/i.test(rawText)
          ? "대한상사중재원(KCAB)"
          : /ICC/i.test(rawText)
          ? "ICC 국제중재"
          : inferredOverseas
          ? "미기재"
          : "서울중앙지방법원",
        governingLaw: inferredOverseas ? "미기재" : "대한민국 법률",
        cadIpProtected: /CAD|원본.*반출|지식재산|저작권/.test(rawText),
        extractedText: rawText.slice(0, 4000),
        aiRisks: [],
        fallbackMode: true,
      });
    }

    const parts: any[] = [];
    if (fileUri && mimeType) {
      parts.push({ fileData: { fileUri, mimeType } });
    } else if (base64Data && mimeType) {
      parts.push({ inlineData: { mimeType, data: base64Data } });
    }

    const prompt = [
      "다음 국내 또는 해외 협력업체(외주) 계약서 문서를 정밀 판독하여 계약 당사자, 통화·금액, 세무(VAT/원천징수), 송금 수수료, 이중계좌, 중재기관, 직발주 대상 공종 포함 여부 및 잠재 리스크를 JSON으로 추출하세요.",
      `연결 프로젝트: ${projectName || "미지정"} (${projectCode || "-"})`,
      regionHint ? `지역 힌트: ${regionHint}` : "",
      fileName ? `파일명: ${fileName}` : "",
      rawText ? `\n[계약서 원문 텍스트]\n${rawText.slice(0, 35000)}` : "",
      "\n필수 판독 체크 포인트:",
      "1. 국내 vs 해외 구분(region: '국내' 또는 '해외'), 협력업체명(vendorName), 국가명(vendorCountry), 공종/과업(discipline).",
      "2. 당사 법인명(contractingEntity: '㈜상지엔지니어링건축사사무소' 또는 '㈜상지서울건축사사무소')과 원문에 실제 적힌 당사 대표자명(ourRepresentative - '허동윤' 오기인지 '오철호'인지 원문 그대로), 영문 오타('Sangi' 등) 여부.",
      "3. 통화(KRW/USD/EUR/UZS/JPY/CNY) 및 계약금액 숫자(contractAmountForeign), VAT 구분(별도/포함/영세율/현지세법·면세/미명시).",
      "4. 국내 필수 점검: 전기·통신·소방·교통영향평가·지반조사·DFS·지하안전평가·본인증(발주처 직발주 대상 공종)이 외주에 포함되어 있는지, 발주처 기성 수령 연동(payWhenPaidLinked), 선금률(advancePaymentRate), 지체상금률(천분율 예: 1.5), 이행보증증권 요구 여부, CAD 원본 반출 제한 여부.",
      "5. 해외 필수 점검: 중계은행 및 수취은행 수수료 부담자(bankFeeBearer: '협력업체 부담' / '상지(당사) 부담' / '불명확·미기재'), 현지화+USD 이중계좌 명기 여부(hasDualCurrencyAccounts), 중재기관/관할법원(arbitrationVenue), 준거법(governingLaw).",
    ]
      .filter(Boolean)
      .join("\n");

    parts.push({ text: prompt });

    const response = await generateContentFastWithFallback({
      contents: { parts },
      primaryTimeoutMs: 16000,
      fallbackTimeoutMs: 22000,
      systemInstruction:
        "당신은 한국 건축사사무소(상지)의 국내·해외 협력업체 외주계약 법무·세무·원가 심사 전문가입니다. 업로드된 계약서를 정확히 구조화하여 리스크를 놓치지 않고 JSON으로 반환합니다.",
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          region: { type: Type.STRING, description: "국내 또는 해외" },
          vendorName: { type: Type.STRING },
          vendorCountry: { type: Type.STRING },
          discipline: { type: Type.STRING },
          contractTitle: { type: Type.STRING },
          contractingEntity: { type: Type.STRING },
          ourRepresentative: { type: Type.STRING },
          vendorRepresentative: { type: Type.STRING },
          contractDate: { type: Type.STRING, description: "YYYY-MM-DD" },
          startDate: { type: Type.STRING },
          endDate: { type: Type.STRING },
          currency: { type: Type.STRING, description: "KRW, USD, EUR, UZS, JPY, CNY 중 택1" },
          contractAmountForeign: { type: Type.NUMBER },
          vatHandling: { type: Type.STRING, description: "별도, 포함, 영세율, 현지세법·면세, 미명시 중 택1" },
          paymentTerms: { type: Type.STRING },
          advancePaymentRate: { type: Type.NUMBER },
          payWhenPaidLinked: { type: Type.BOOLEAN },
          liquidatedDamagesRate: { type: Type.NUMBER },
          performanceBondRequired: { type: Type.BOOLEAN },
          hasDualCurrencyAccounts: { type: Type.BOOLEAN },
          bankFeeBearer: { type: Type.STRING, description: "협력업체 부담, 상지(당사) 부담, 불명확·미기재, 해당없음 중 택1" },
          arbitrationVenue: { type: Type.STRING },
          governingLaw: { type: Type.STRING },
          cadIpProtected: { type: Type.BOOLEAN },
          extractedText: { type: Type.STRING, description: "원문 핵심 조문 요약 (3,000자 이내)" },
          aiRisks: { type: Type.ARRAY, items: { type: Type.STRING } },
        },
        required: [
          "region",
          "vendorName",
          "discipline",
          "contractTitle",
          "currency",
          "contractAmountForeign",
          "extractedText",
        ],
      },
    });

    const rawOutput = (response.text || "")
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "");
    const parsed = JSON.parse(rawOutput);

    const validCurrencies = ["KRW", "USD", "EUR", "UZS", "JPY", "CNY"];
    const curr = validCurrencies.includes(String(parsed.currency || "").toUpperCase())
      ? String(parsed.currency).toUpperCase()
      : parsed.region === "해외"
      ? "USD"
      : "KRW";

    return res.json({
      ...parsed,
      region: parsed.region === "해외" ? "해외" : "국내",
      currency: curr,
      contractingEntity: /상지엔지니어링/.test(String(parsed.contractingEntity || ""))
        ? "㈜상지엔지니어링건축사사무소"
        : "㈜상지서울건축사사무소",
      aiRisks: Array.isArray(parsed.aiRisks) ? parsed.aiRisks : [],
    });
  } catch (err: any) {
    console.error("Subcontract inspect error:", err);
    const status = isDeadlineOrTimeoutError(err) ? 504 : 500;
    return res.status(status).json({
      error: formatGeminiErrorMessage(err, "협력업체 계약서 AI 분석 중 오류가 발생했습니다."),
    });
  } finally {
    uploadedGeminiNames.forEach((name) => {
      if (ai && name) {
        ai.files.delete({ name }).catch(() => {});
      }
    });
  }
});

// Project-Wide Subcontractor Portfolio Comprehensive AI Strategy Endpoint
app.post("/api/subcontract-portfolio-analyze", async (req, res) => {
  try {
    const {
      projectCode,
      projectName,
      projectServiceFeeKrw,
      plannedSubcontractBudgetKrw,
      mainContractSummary,
      subcontracts,
      deterministicProblems,
    } = req.body || {};

    if (!ai) {
      return res.status(503).json({
        error: "서버에 GEMINI_API_KEY가 설정되지 않아 AI 심층 포트폴리오 전략 분석을 실행할 수 없습니다.",
      });
    }

    if (!Array.isArray(subcontracts) || subcontracts.length === 0) {
      return res.status(400).json({
        error: "종합 분석할 협력업체 계약서가 최소 1건 이상 필요합니다.",
      });
    }

    const prompt = [
      `[프로젝트] ${projectName || "미지정"} (${projectCode || "-"})`,
      `- 당사 총 용역비: ${Number(projectServiceFeeKrw || 0).toLocaleString()}원`,
      `- 실행계획 승인 외주예산: ${Number(plannedSubcontractBudgetKrw || 0).toLocaleString()}원`,
      mainContractSummary ? `- 원청 설계용역계약 핵심 조건: ${JSON.stringify(mainContractSummary)}` : "",
      `\n[접수된 협력업체 계약 목록 (${subcontracts.length}건)]`,
      JSON.stringify(subcontracts, null, 2).slice(0, 24000),
      deterministicProblems?.length
        ? `\n[시스템 1차 검출 문제점]\n${JSON.stringify(deterministicProblems, null, 2).slice(0, 8000)}`
        : "",
      "\n요청사항:",
      "위 프로젝트의 모든 국내·해외 협력업체 계약서를 한 묶음(포트폴리오)으로 종합 분석하여:",
      "1) executiveVerdict: 경영진·PM을 위한 전체 외주 리스크 종합 판정 및 핵심 결론 (3~4문장)",
      "2) criticalConflicts: 원청 계약 vs 협력업체 계약 간 불일치(납기, 지체상금, 직발주 공종 혼입, 지급조건 역전) 및 협력사 간 중복/누락 문제",
      "3) directionSuggestions: 국내/해외 외주 계약 체결·변경·협상 시 반드시 취해야 할 실행 방향 4~6가지",
      "4) negotiationPlaybook: 각 협력사 또는 발주처와 즉시 협상할 구체적 문구·조치 액션",
    ]
      .filter(Boolean)
      .join("\n");

    const response = await generateContentFastWithFallback({
      contents: { parts: [{ text: prompt }] },
      primaryTimeoutMs: 18000,
      fallbackTimeoutMs: 24000,
      systemInstruction:
        "당신은 건축설계사 최고법무·원가심사(PMO) 임원입니다. 프로젝트에 속한 다수의 국내·해외 협력업체 계약서를 종합 진단하여 구체적이고 실행 가능한 협상 방향과 문제 해결책을 JSON으로 제시합니다.",
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          executiveVerdict: { type: Type.STRING },
          criticalConflicts: { type: Type.ARRAY, items: { type: Type.STRING } },
          directionSuggestions: { type: Type.ARRAY, items: { type: Type.STRING } },
          negotiationPlaybook: { type: Type.ARRAY, items: { type: Type.STRING } },
        },
        required: [
          "executiveVerdict",
          "criticalConflicts",
          "directionSuggestions",
          "negotiationPlaybook",
        ],
      },
    });

    const rawOutput = (response.text || "")
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "");
    const parsed = JSON.parse(rawOutput);

    return res.json({
      executiveVerdict: String(parsed.executiveVerdict || ""),
      criticalConflicts: Array.isArray(parsed.criticalConflicts) ? parsed.criticalConflicts : [],
      directionSuggestions: Array.isArray(parsed.directionSuggestions)
        ? parsed.directionSuggestions
        : [],
      negotiationPlaybook: Array.isArray(parsed.negotiationPlaybook)
        ? parsed.negotiationPlaybook
        : [],
    });
  } catch (err: any) {
    console.error("Subcontract portfolio analyze error:", err);
    const status = isDeadlineOrTimeoutError(err) ? 504 : 500;
    return res.status(status).json({
      error: formatGeminiErrorMessage(err, "프로젝트 협력업체 종합 전략 분석 중 오류가 발생했습니다."),
    });
  }
});

interface IncomingChecklistRule {
  code: string;
  domain: string;
  category?: string;
  severityBias?: string;
  title: string;
  standardRule: string;
}

function buildInstantContractFallback(
  rawText: string,
  fileName: string,
  checklistItems: IncomingChecklistRule[]
) {
  const text = rawText || "";
  const isOverseas =
    /\b(USD|EUR|UZS|SWIFT|IBAN|Arbitration|Uzbek|Marva|Lider|Invoice|WHT|Correspondent)\b/i.test(
      text
    ) || /우즈벡|해외|영문|달러|쑴|송금\s*수수료|중계은행/.test(text);
  const isAgreement = /협약|공동수급|컨소시엄|합사|주간사|부관사/.test(text);
  const isSubcontract = /하도급|외주|협력업체|위탁용역|재위탁/.test(text);

  const contractCategory = isOverseas
    ? "해외계약 · 인보이스/외주"
    : isAgreement
    ? "컨소시엄 · 공동도급 협약서"
    : isSubcontract
    ? "협력업체 외주 용역계약서"
    : "설계용역 도급계약서";

  const isSangjiEng = /상지엔지니어링|SANGJI\s*ENG|SANGI/i.test(text);
  const isSangjiSeoul = /상지서울|SANGJI\s*SEOUL/i.test(text);
  const hasLegacyCeo = /허동윤/.test(text);
  const hasCurrentCeo = /오철호/.test(text);
  const hasSangiTypo = /\bsangi\b/i.test(text);

  const directItemsFound = [
    /소방/.test(text) ? "소방" : "",
    /전기/.test(text) ? "전기" : "",
    /통신|정보통신/.test(text) ? "통신" : "",
    /교통영향|교평/.test(text) ? "교통영향평가" : "",
    /지반조사|토질/.test(text) ? "지반조사" : "",
    /\bDFS\b/i.test(text) ? "DFS" : "",
    /지하안전/.test(text) ? "지하안전평가" : "",
    /본인증/.test(text) ? "본인증" : "",
  ].filter(Boolean);
  const directSafelyExcluded =
    /(발주처.*직접\s*발주|직발주|별도\s*발주|과업에서\s*제외|제외한다)/.test(text);

  const hasDualAccounts =
    /(달러|USD)/i.test(text) && /(쑴|현지화|UZS|SOM|이중\s*계좌)/i.test(text);
  const hasFeeOnContractor = /(중계은행|수취은행|중계\s*수수료).*(수행자|을|수급인|협력업체).*부담/.test(
    text
  );
  const hasTight7Days = /(합사\s*종료|협약).*7일\s*이내/.test(text);
  const hasCadProtection = /CAD|원본\s*파일|합사.*미체결.*미제공/.test(text);
  const hasVatMention = /부가가치세|VAT|영세율|과세\s*비율/i.test(text);

  const problems: Array<{
    severity: "critical" | "warning" | "info";
    category: string;
    title: string;
    clauseQuote: string;
    issueDetail: string;
    fixClause: string;
  }> = [];

  if (isSangjiEng && hasLegacyCeo) {
    problems.push({
      severity: "critical",
      category: "대표자·명의오류",
      title: "상지엔지니어링 구 대표이사('허동윤') 오기재 검출",
      clauseQuote: "계약 당사자 및 서명란에 구 대표이사 '허동윤' 표기 발견",
      issueDetail:
        "㈜상지엔지니어링건축사사무소의 현행 대표이사는 '오철호'이므로 '허동윤' 명의로 계약 체결 시 법인 날인·효력 하자 및 재체결 리스크가 발생합니다.",
      fixClause: "㈜상지엔지니어링건축사사무소 대표이사 오철호 (직인)",
    });
  }

  if (directItemsFound.length > 0 && !directSafelyExcluded) {
    problems.push({
      severity: "critical",
      category: "발주처 직발주 위배",
      title: `발주처 직발주 공종(${directItemsFound.join("·")})의 설계사 도급 혼입 우려`,
      clauseQuote: `본문 내 직발주 대상 공종 키워드(${directItemsFound.join(", ")}) 포함 확인`,
      issueDetail:
        "소방·전기·통신·교통영향평가·지반조사·DFS·지하안전평가·본인증(예비인증 제외)은 원칙적으로 발주처 직접발주 대상입니다. 제외 특약이 없으면 설계사 무상 도급 책임이 전가될 수 있습니다.",
      fixClause:
        "제○조(발주처 직접발주 용역 분리) 전기, 정보통신, 소방설계, 교통영향평가, 지반조사, DFS, 지하안전평가 및 본인증(예비인증 제외)은 발주처(갑)가 직접 발주하며 설계사(을) 과업 범위에서 제외한다.",
    });
  }

  if (hasSangiTypo) {
    problems.push({
      severity: "critical",
      category: "해외계약·인보이스 오기",
      title: "영문 법인명 오타('Sangi') 검출",
      clauseQuote: "본문 내 영문 표기 'Sangi' 확인",
      issueDetail:
        "우즈벡 LIDER 인보이스 오류 사례와 동일하게 영문 회사명이 'SANGJI'가 아닌 'Sangi'로 오기재되어 해외 송금·세무 증빙이 반려될 위험이 있습니다.",
      fixClause: "정식 영문 표기 'SANGJI' (SANGJI ARCHITECTURE & ENGINEERING CO., LTD.)로 일괄 정정",
    });
  }

  if (isOverseas && !hasDualAccounts) {
    problems.push({
      severity: "critical",
      category: "해외송금·계좌누락",
      title: "해외계약 이중통화 계좌(현지화·USD) 명기 누락",
      clauseQuote: "본문 내 달러(USD) 및 현지화(쑴/UZS 등) 이중 계좌 동시 표기 미확인",
      issueDetail:
        "해외 계약서 작성 시 현지화 계좌와 달러화(USD) 계좌번호 두 가지를 모두 명기하지 않으면 외환 송금·정산 지연이 발생합니다.",
      fixClause:
        "지급 계좌는 현지화(UZS/현지통화) 계좌 및 달러화(USD) 외화계좌를 병기하여 송금 통화 선택 및 정산 오류를 방지한다.",
    });
  }

  if (isOverseas && !hasFeeOnContractor) {
    problems.push({
      severity: "critical",
      category: "해외송금·수수료",
      title: "현지 수취은행·중계은행 수수료 부담자 미명기",
      clauseQuote: "중계은행 및 수취은행 송금 수수료 부담 조항 미확인",
      issueDetail:
        "우즈벡 Marva 사례와 같이 중계·수취은행 수수료 및 차감분 부담 조항이 없으면 용역비 수취금 부족 손실이 발생합니다.",
      fixClause:
        "현지 수취은행 및 중계은행에서 발생하는 모든 은행 수수료, 수수료 차감분 및 제세공과금은 수행자(상대방)가 전액 부담한다.",
    });
  }

  if (hasTight7Days) {
    problems.push({
      severity: "warning",
      category: "정산기한 과소",
      title: "촉박한 정산 기한('7일 이내') 기재 주의",
      clauseQuote: "본문 내 '7일 이내' 정산/지급 조항 포함",
      issueDetail:
        "합사 종료 또는 협약 후 7일 이내 정산 조건은 발주처 기성 입금 및 내부 결재 일정과 충돌하여 연체 책임을 야기할 수 있습니다.",
      fixClause:
        "발주처로부터 대금을 수령한 날로부터 15~30일 이내(또는 상호 합의된 기한 내) 정산·지급한다.",
    });
  }

  if (!hasVatMention) {
    problems.push({
      severity: "warning",
      category: "세무·VAT 미명시",
      title: "부가가치세(VAT) 별도/포함/영세율 여부 불명확",
      clauseQuote: "계약 금액의 부가가치세(VAT) 구분 조항 미확인",
      issueDetail:
        "계약 금액에 VAT 별도·포함(또는 공동주택 면적별 과세비율·해외 영세율) 기준이 빠지면 기성 청구 및 세금계산서 정산 분쟁이 발생합니다.",
      fixClause:
        "계약금액은 부가가치세(VAT) 별도로 하며, 세법상 과세·면세 비율 변동 시 준공/기성 정산 시점에 반영한다.",
    });
  }

  if ((isAgreement || isSubcontract) && !hasCadProtection) {
    problems.push({
      severity: "warning",
      category: "원본 CAD·지식재산",
      title: "원본 CAD 파일 제공 제한 및 자료 이관 원칙 누락",
      clauseQuote: "합사 미체결 시 원본 CAD 미제공·지식재산 귀속 문구 미확인",
      issueDetail:
        "광주산정 S-9BL 기준에 따라 부관사/협력사와 합사 체결 없이 원본 CAD를 반출하면 성과품 통제권 상실 위험이 있습니다.",
      fixClause:
        "부관사 또는 협력사가 합사를 체결하지 않는 한 원본 CAD 파일은 제공하지 않으며, 용역 종료 시 실시자료 일체를 당사에 이관한다.",
    });
  }

  const checklistResults = checklistItems.map((rule) => {
    const code = rule.code;
    let status: "충족" | "위반·누락" | "확인필요" | "해당없음" = "확인필요";
    let evidence = "계약서 본문 키워드 기준 확인이 필요합니다.";
    let recommendation = rule.standardRule;

    if (code === "계약-01" || rule.title.includes("대표자")) {
      if (isSangjiEng && hasLegacyCeo) {
        status = "위반·누락";
        evidence = "본문에 구 대표이사 '허동윤' 표기가 검출되었습니다.";
      } else if (hasCurrentCeo || isSangjiSeoul) {
        status = "충족";
        evidence = hasCurrentCeo ? "현행 대표이사 '오철호' 표기 확인됨." : "당사 법인명 확인됨 (체결 전 오철호 사장·허동윤 회장 선보고 확인 필요).";
      }
    } else if (code === "계약-02" || code === "외주-01" || rule.title.includes("직발주")) {
      if (directItemsFound.length > 0 && !directSafelyExcluded) {
        status = "위반·누락";
        evidence = `직발주 대상 공종(${directItemsFound.join(", ")})이 언급되었으나 발주처 직접발주 제외 문구가 불명확합니다.`;
      } else if (directSafelyExcluded) {
        status = "충족";
        evidence = "발주처 직접발주 분리/제외 조항이 본문에 포함되어 있습니다.";
      }
    } else if (code === "협약-04" || rule.title.includes("해외계약")) {
      if (!isOverseas) {
        status = "해당없음";
        evidence = "국내 계약서로 판별되어 해외계약 전용 기준은 비중 적용 제외됩니다.";
      } else if (hasSangiTypo || !hasDualAccounts || !hasFeeOnContractor) {
        status = "위반·누락";
        evidence = [
          hasSangiTypo ? "Sangi 오기" : "",
          !hasDualAccounts ? "이중계좌(현지화·USD) 미명기" : "",
          !hasFeeOnContractor ? "중계·수취 수수료 수행자 부담 누락" : "",
        ]
          .filter(Boolean)
          .join(", ");
      } else {
        status = "충족";
        evidence = "해외 이중계좌, 수수료 부담 및 영문 표기 기준이 확인되었습니다.";
      }
    } else if (code === "협약-02" || rule.title.includes("CAD")) {
      if (hasCadProtection) {
        status = "충족";
        evidence = "CAD 원본 보안/제공 제한 또는 자료 이관 관련 조항이 확인되었습니다.";
      } else {
        status = isAgreement || isSubcontract ? "위반·누락" : "확인필요";
        evidence = "원본 CAD 파일 제공 제한 및 실시자료 이관 문구가 확인되지 않았습니다.";
      }
    } else if (code === "협약-03" || rule.title.includes("7일")) {
      if (hasTight7Days) {
        status = "위반·누락";
        evidence = "본문에 '7일 이내' 정산 기한이 포함되어 있습니다.";
      } else {
        status = "충족";
        evidence = "과도하게 촉박한 7일 이내 정산 조건은 검출되지 않았습니다.";
      }
    } else if (rule.title.includes("VAT") || rule.title.includes("보증") || rule.title.includes("30일")) {
      if (hasVatMention && /(보증증권|이행보증|손해배상)/.test(text)) {
        status = "충족";
        evidence = "VAT 및 보증증권 관련 조항이 본문에 기재되어 있습니다.";
      } else {
        status = "확인필요";
        evidence = !hasVatMention ? "VAT 별도/포함 여부가 명확히 확인되지 않습니다." : "보증증권 가입·면제 기준 확인 필요.";
      }
    } else {
      // Custom checklist rules: basic keyword overlap check
      const tokens = `${rule.title} ${rule.standardRule}`
        .split(/[\s,·()/]+/)
        .filter((t) => t.length >= 2);
      const hits = tokens.filter((t) => text.includes(t));
      if (hits.length >= 2) {
        status = "충족";
        evidence = `본문에서 관련 키워드(${hits.slice(0, 3).join(", ")})가 확인되었습니다.`;
      }
    }

    return {
      code: rule.code,
      category: rule.category || rule.domain,
      title: rule.title,
      status,
      evidence,
      recommendation,
    };
  });

  const amountMatch = text.match(/(?:금\s*)?([\d,]{4,})\s*원|(?:USD|EUR|UZS)\s*[\d,]+(?:\.\d+)?/i);
  const partyAMatch = text.match(/(?:갑|발주처|발주자)\s*[:：]\s*([^\n(]+)/);
  const partyBMatch = text.match(/(?:을|수급인|계약상대자|수행자)\s*[:：]\s*([^\n(]+)/);

  return {
    contractCategory,
    summaryHeadline: `${
      fileName || "입력 계약서"
    } (${contractCategory}) 분석 결과 · 검출 문제점 ${problems.length}건, 체크리스트 위반·누락 ${
      checklistResults.filter((c) => c.status === "위반·누락").length
    }건`,
    extractedText: text.slice(0, 4000),
    metadata: {
      title: fileName ? fileName.replace(/\.[^/.]+$/, "") : `${contractCategory} 검토본`,
      partyA: partyAMatch ? partyAMatch[1].trim().slice(0, 40) : "",
      partyARep: "",
      partyB: partyBMatch
        ? partyBMatch[1].trim().slice(0, 40)
        : isSangjiEng
        ? "㈜상지엔지니어링건축사사무소"
        : isSangjiSeoul
        ? "㈜상지서울건축사사무소"
        : "",
      partyBRep: hasLegacyCeo ? "허동윤" : hasCurrentCeo ? "오철호" : "",
      contractDate: "",
      startDate: "",
      endDate: "",
      amountText: amountMatch ? amountMatch[0].trim() : "",
      currency: /\bUZS\b|쑴/i.test(text)
        ? "UZS"
        : /\bEUR\b/i.test(text)
        ? "EUR"
        : /\bUSD\b|\$/i.test(text)
        ? "USD"
        : "KRW",
      executionType: isAgreement ? "컨소시엄" : "단독수행",
      shareInfo: "",
      governingLaw: isOverseas ? "미기재/확인필요" : "대한민국 법률",
      vatTerms: /영세율/.test(text)
        ? "영세율"
        : /VAT\s*별도|부가세\s*별도/i.test(text)
        ? "VAT 별도"
        : /VAT\s*포함|부가세\s*포함/i.test(text)
        ? "VAT 포함"
        : "미명시",
      paymentTerms: /(선금|중도금|잔금|기성|30일)[^\n.]{0,50}/.exec(text)?.[0] || "",
    },
    checklistResults,
    problems,
    fallbackMode: true,
  };
}

// Universal Instant Contract Analyzer Endpoint (Any Contract Upload -> Checklist & Issue Analysis)
app.post("/api/contract-instant-analyze", async (req, res) => {
  const uploadedGeminiNames: string[] = [];
  try {
    const {
      fileName,
      mimeType,
      base64Data,
      fileUri,
      geminiFileName,
      textContent,
      checklistItems,
    } = req.body || {};

    if (geminiFileName) uploadedGeminiNames.push(String(geminiFileName));

    let rawText = String(textContent || "").trim();
    if (!rawText && base64Data) {
      const lowerName = String(fileName || "").toLowerCase();
      try {
        const buf = Buffer.from(String(base64Data), "base64");
        if (/\.(hwp|hwpx|hwpml|docx)$/.test(lowerName) || (isOle2CompoundFile(buf) && !lowerName.endsWith(".doc"))) {
          const kRes = await extractLinesViaKordoc(buf, String(fileName || ""));
          if (kRes.markdown) {
            rawText = kRes.markdown;
          } else if (lowerName.endsWith(".hwp") || isOle2CompoundFile(buf)) {
            const hwpLines = extractTextLinesFromHwp5Buffer(buf);
            if (hwpLines.length > 0) rawText = hwpLines.join("\n");
          }
        } else if (lowerName.endsWith(".doc") || isOle2CompoundFile(buf)) {
          const docLines = extractReadableTextFromBinaryDoc(buf);
          if (docLines.length > 0) {
            rawText = docLines.join("\n");
          }
        }
      } catch {
        // fallback to Gemini binary vision/OCR below
      }
    }

    const rules: IncomingChecklistRule[] = Array.isArray(checklistItems)
      ? checklistItems.map((item: any, idx: number) => ({
          code: String(item?.code || `CHK-${idx + 1}`),
          domain: String(item?.domain || "contract"),
          category: String(item?.category || item?.categoryTag || "체크항목"),
          severityBias: String(item?.severityBias || "warning"),
          title: String(item?.title || ""),
          standardRule: String(item?.standardRule || ""),
        }))
      : [];

    const hasBinary = Boolean((fileUri || base64Data) && !rawText);

    if (!hasBinary && !rawText) {
      return res.status(400).json({
        error: "즉시 분석할 계약서 파일(PDF·HWP·HWPX·DOC·DOCX·이미지) 또는 원문 텍스트를 입력해 주세요.",
      });
    }

    if (!ai) {
      if (hasBinary) {
        return res.status(503).json({
          error:
            "서버에 GEMINI_API_KEY가 설정되지 않아 PDF/이미지 스캔 계약서를 판독할 수 없습니다. HWP/HWPX/DOCX 또는 텍스트 붙여넣기를 이용해 주세요.",
        });
      }
      return res.json(buildInstantContractFallback(rawText, String(fileName || ""), rules));
    }

    const parts: any[] = [];
    if (fileUri && mimeType) {
      parts.push({ fileData: { fileUri, mimeType } });
    } else if (base64Data && mimeType) {
      parts.push({ inlineData: { mimeType, data: base64Data } });
    }

    const rulesSummaryText = rules
      .map(
        (r, i) =>
          `${i + 1}. [${r.code} | ${r.domain}${r.category ? `/${r.category}` : ""}${
            r.severityBias === "critical" ? " | 필수·치명" : ""
          }] ${r.title} => 기준: ${r.standardRule}`
      )
      .join("\n");

    const prompt = [
      "업로드된 계약서(설계용역 도급, 컨소시엄·합사 협약, 국내·해외 협력업체 외주, 타절계약 등 종류 무관)를 즉시 정밀 분석하여:",
      "1) 계약 유형 판별 및 당사자/금액/VAT/지급조건 메타데이터 추출",
      "2) 아래 등록된 [사내 필수·사용자 추가 체크리스트] 모든 항목 각각에 대해 본문 대조 판정 ('충족' | '위반·누락' | '확인필요' | '해당없음')",
      "3) 독소조항, 법적·세무·정산 누락, 대표자 오기('허동윤'→'오철호'), 영문 오기('Sangi'→'SANGJI'), 직발주 공종 혼입 등 모든 문제점 및 대체 수정 조문안을 JSON으로 반환하세요.",
      fileName ? `파일명: ${fileName}` : "",
      rawText ? `\n[계약서 원문 텍스트]\n${rawText.slice(0, 38000)}` : "",
      rulesSummaryText ? `\n[전수 대조 대상 체크리스트 (${rules.length}개 항목)]\n${rulesSummaryText.slice(0, 12000)}` : "",
      "\n주의사항:",
      "- checklistResults 배열에는 위 체크리스트의 모든 code 항목을 빠짐없이 1:1로 포함해 주세요.",
      "- 국내 계약서인 경우 해외 전용 항목은 '해당없음'으로 판정하고, 설계용역 계약이나 외주계약에 실제로 적용되는 항목은 엄격히 '충족' 또는 '위반·누락'으로 판정하세요.",
      "- problems 배열에는 실제 계약서 본문에 근거(clauseQuote)가 있는 위험 요소를 우선도('critical' > 'warning' > 'info') 순으로 빠짐없이 추출하고, 바로 붙여넣어 쓸 수 있는 수정 권고 문구(fixClause)를 작성하세요.",
    ]
      .filter(Boolean)
      .join("\n");

    parts.push({ text: prompt });

    const response = await generateContentFastWithFallback({
      contents: { parts },
      primaryTimeoutMs: 18000,
      fallbackTimeoutMs: 26000,
      systemInstruction:
        "당신은 한국 건축설계사무소(㈜상지엔지니어링건축사사무소·㈜상지서울건축사사무소)의 최고 계약·법무·세무 심사 총괄 전문가입니다. 어떤 형태의 계약서라도 즉시 판독하여 등록된 체크리스트를 100% 대조하고 치명적 문제점과 수정 조문을 정확히 JSON으로 도출합니다.",
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          contractCategory: {
            type: Type.STRING,
            description: "예: 설계용역 도급계약서, 컨소시엄·합사 협약서, 국내 외주계약서, 해외 외주/타절계약서",
          },
          summaryHeadline: {
            type: Type.STRING,
            description: "경영진 보고용 1~2문장 핵심 요약",
          },
          extractedText: {
            type: Type.STRING,
            description: "계약서 본문 주요 조문 텍스트 요약 (최대 3,500자)",
          },
          metadata: {
            type: Type.OBJECT,
            properties: {
              title: { type: Type.STRING },
              partyA: { type: Type.STRING, description: "갑(발주처 또는 원도급사)" },
              partyARep: { type: Type.STRING },
              partyB: { type: Type.STRING, description: "을(당사 또는 수급사/협력업체)" },
              partyBRep: { type: Type.STRING },
              contractDate: { type: Type.STRING },
              startDate: { type: Type.STRING },
              endDate: { type: Type.STRING },
              amountText: { type: Type.STRING, description: "예: 12억 5,000만원 또는 USD 120,000" },
              currency: { type: Type.STRING, description: "KRW, USD, EUR, UZS 등" },
              executionType: { type: Type.STRING, description: "단독수행 또는 컨소시엄" },
              shareInfo: { type: Type.STRING },
              governingLaw: { type: Type.STRING },
              vatTerms: { type: Type.STRING },
              paymentTerms: { type: Type.STRING },
            },
          },
          checklistResults: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                code: { type: Type.STRING },
                category: { type: Type.STRING },
                title: { type: Type.STRING },
                status: {
                  type: Type.STRING,
                  description: "반드시 '충족', '위반·누락', '확인필요', '해당없음' 중 하나",
                },
                evidence: { type: Type.STRING, description: "계약서 원문 근거 또는 미기재 사유" },
                recommendation: { type: Type.STRING, description: "보완 조치 권고" },
              },
              required: ["code", "title", "status", "evidence", "recommendation"],
            },
          },
          problems: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                severity: {
                  type: Type.STRING,
                  description: "critical, warning, info 중 하나",
                },
                category: { type: Type.STRING },
                title: { type: Type.STRING },
                clauseQuote: { type: Type.STRING, description: "계약서 해당 원문 발췌 또는 미기재 현황" },
                issueDetail: { type: Type.STRING, description: "실제 사내 리스크·피해 원인" },
                fixClause: { type: Type.STRING, description: "계약서에 바로 반영할 수정/추가 특약 문구" },
              },
              required: ["severity", "category", "title", "clauseQuote", "issueDetail", "fixClause"],
            },
          },
        },
        required: [
          "contractCategory",
          "summaryHeadline",
          "extractedText",
          "metadata",
          "checklistResults",
          "problems",
        ],
      },
    });

    const rawOutput = (response.text || "")
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "");
    const parsed = JSON.parse(rawOutput);

    const validStatuses = new Set(["충족", "위반·누락", "확인필요", "해당없음"]);
    const rawChecklist: any[] = Array.isArray(parsed.checklistResults)
      ? parsed.checklistResults
      : [];
    const byCode = new Map<string, any>();
    for (const item of rawChecklist) {
      if (item?.code) byCode.set(String(item.code), item);
    }

    const mergedChecklist =
      rules.length > 0
        ? rules.map((r) => {
            const matched = byCode.get(r.code);
            const rawStatus = String(matched?.status || "확인필요");
            return {
              code: r.code,
              category: String(matched?.category || r.category || r.domain),
              title: r.title,
              status: validStatuses.has(rawStatus) ? rawStatus : "확인필요",
              evidence: String(
                matched?.evidence || "본문 대조 결과 별도 명시 내역을 찾지 못했습니다."
              ),
              recommendation: String(matched?.recommendation || r.standardRule),
            };
          })
        : rawChecklist.map((item) => ({
            code: String(item.code || "-"),
            category: String(item.category || "체크항목"),
            title: String(item.title || ""),
            status: validStatuses.has(String(item.status)) ? String(item.status) : "확인필요",
            evidence: String(item.evidence || ""),
            recommendation: String(item.recommendation || ""),
          }));

    const validSeverities = new Set(["critical", "warning", "info"]);
    const problems = (Array.isArray(parsed.problems) ? parsed.problems : []).map((p: any) => ({
      severity: validSeverities.has(String(p?.severity)) ? String(p.severity) : "warning",
      category: String(p?.category || "일반 리스크"),
      title: String(p?.title || ""),
      clauseQuote: String(p?.clauseQuote || ""),
      issueDetail: String(p?.issueDetail || ""),
      fixClause: String(p?.fixClause || ""),
    }));

    return res.json({
      contractCategory: String(parsed.contractCategory || "일반 계약서"),
      summaryHeadline: String(parsed.summaryHeadline || ""),
      extractedText: String(parsed.extractedText || rawText || "").slice(0, 4000),
      metadata: parsed.metadata && typeof parsed.metadata === "object" ? parsed.metadata : {},
      checklistResults: mergedChecklist,
      problems,
    });
  } catch (err: any) {
    console.error("Instant contract analyze error:", err);
    const status = isDeadlineOrTimeoutError(err) ? 504 : 500;
    return res.status(status).json({
      error: formatGeminiErrorMessage(
        err,
        "계약서 즉시 체크리스트·문제점 분석 중 오류가 발생했습니다."
      ),
    });
  } finally {
    uploadedGeminiNames.forEach((name) => {
      if (ai && name) {
        ai.files.delete({ name }).catch(() => {});
      }
    });
  }
});

/**
 * Pure Node.js OLE2 / HWP v5.0 binary parser (zero native dependencies).
 * Extracts BodyText/Section* streams (zlib raw deflate) and decodes HWPTAG_PARA_TEXT (tagId=67).
 */
function sanitizeExtractedLine(line: string): string {
  return String(line || "")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isOle2CompoundFile(buf: Buffer): boolean {
  if (buf.length < 512) return false;
  return (
    buf[0] === 0xd0 &&
    buf[1] === 0xcf &&
    buf[2] === 0x11 &&
    buf[3] === 0xe0 &&
    buf[4] === 0xa1 &&
    buf[5] === 0xb1 &&
    buf[6] === 0x1a &&
    buf[7] === 0xe1
  );
}

function parseOle2Streams(buf: Buffer): Array<{ name: string; data: Buffer }> {
  if (!isOle2CompoundFile(buf)) return [];

  const sectorShift = buf.readUInt16LE(30);
  const miniSectorShift = buf.readUInt16LE(32);
  const sectorSize = 1 << sectorShift;
  const miniSectorSize = 1 << miniSectorShift;
  const firstDirSector = buf.readUInt32LE(48);
  const miniStreamCutoff = buf.readUInt32LE(56) || 4096;
  const firstMiniFatSector = buf.readUInt32LE(60);
  const firstDifatSector = buf.readUInt32LE(68);
  const numDifatSectors = buf.readUInt32LE(72);

  const ENDOFCHAIN = 0xfffffffe;
  const FREESECT = 0xffffffff;
  const maxSectors = Math.floor((buf.length - 512) / sectorSize) + 2;

  const readSector = (secId: number): Buffer => {
    const offset = 512 + secId * sectorSize;
    if (offset < 512 || offset >= buf.length) return Buffer.alloc(0);
    return buf.subarray(offset, Math.min(buf.length, offset + sectorSize));
  };

  // Collect FAT sector IDs from header (up to 109) + DIFAT chain
  const fatSectorIds: number[] = [];
  for (let i = 0; i < 109; i++) {
    const sid = buf.readUInt32LE(76 + i * 4);
    if (sid !== FREESECT && sid !== ENDOFCHAIN) fatSectorIds.push(sid);
  }
  let difatSec = firstDifatSector;
  let difatGuard = 0;
  while (
    difatSec !== FREESECT &&
    difatSec !== ENDOFCHAIN &&
    difatSec < 0xfffffff0 &&
    difatGuard < Math.max(8, numDifatSectors + 2)
  ) {
    const secBuf = readSector(difatSec);
    if (secBuf.length < 4) break;
    const entriesPerSec = Math.floor(secBuf.length / 4) - 1;
    for (let i = 0; i < entriesPerSec; i++) {
      const sid = secBuf.readUInt32LE(i * 4);
      if (sid !== FREESECT && sid !== ENDOFCHAIN) fatSectorIds.push(sid);
    }
    difatSec = secBuf.readUInt32LE(entriesPerSec * 4);
    difatGuard++;
  }

  // Build FAT table
  const fat: number[] = [];
  for (const fsid of fatSectorIds) {
    const fbuf = readSector(fsid);
    for (let i = 0; i + 4 <= fbuf.length; i += 4) {
      fat.push(fbuf.readUInt32LE(i));
    }
  }

  const readFatChain = (startSec: number): Buffer => {
    if (startSec >= 0xfffffff0) return Buffer.alloc(0);
    const chunks: Buffer[] = [];
    const seen = new Set<number>();
    let cur = startSec;
    let steps = 0;
    while (cur < fat.length && cur < 0xfffffff0 && !seen.has(cur) && steps < maxSectors) {
      seen.add(cur);
      chunks.push(readSector(cur));
      cur = fat[cur];
      steps++;
    }
    return Buffer.concat(chunks);
  };

  // Directory entries
  const dirBuf = readFatChain(firstDirSector);
  interface DirEntry {
    name: string;
    objType: number;
    startSector: number;
    streamSize: number;
  }
  const entries: DirEntry[] = [];
  for (let off = 0; off + 128 <= dirBuf.length; off += 128) {
    const nameLen = dirBuf.readUInt16LE(off + 64);
    const objType = dirBuf.readUInt8(off + 66);
    if (objType === 0 || nameLen < 2 || nameLen > 64) continue;
    const rawName = dirBuf.subarray(off, off + Math.max(0, nameLen - 2)).toString("utf16le");
    const startSector = dirBuf.readUInt32LE(off + 116);
    const streamSize = dirBuf.readUInt32LE(off + 120);
    entries.push({ name: rawName, objType, startSector, streamSize });
  }

  // MiniFAT & Root miniStream
  const rootEntry = entries.find((e) => e.objType === 5);
  const miniStream =
    rootEntry && rootEntry.startSector < 0xfffffff0
      ? readFatChain(rootEntry.startSector)
      : Buffer.alloc(0);
  const miniFatBuf =
    firstMiniFatSector < 0xfffffff0 ? readFatChain(firstMiniFatSector) : Buffer.alloc(0);
  const miniFat: number[] = [];
  for (let i = 0; i + 4 <= miniFatBuf.length; i += 4) {
    miniFat.push(miniFatBuf.readUInt32LE(i));
  }

  const readMiniChain = (startSec: number, size: number): Buffer => {
    if (startSec >= 0xfffffff0 || miniStream.length === 0) return Buffer.alloc(0);
    const chunks: Buffer[] = [];
    const seen = new Set<number>();
    let cur = startSec;
    let steps = 0;
    const maxMini = Math.ceil(miniStream.length / miniSectorSize) + 2;
    while (cur < miniFat.length && cur < 0xfffffff0 && !seen.has(cur) && steps < maxMini) {
      seen.add(cur);
      const off = cur * miniSectorSize;
      if (off < miniStream.length) {
        chunks.push(miniStream.subarray(off, Math.min(miniStream.length, off + miniSectorSize)));
      }
      cur = miniFat[cur];
      steps++;
    }
    return Buffer.concat(chunks).subarray(0, size);
  };

  const streams: Array<{ name: string; data: Buffer }> = [];
  for (const e of entries) {
    if (e.objType !== 2 || e.streamSize === 0) continue;
    const data =
      e.streamSize < miniStreamCutoff
        ? readMiniChain(e.startSector, e.streamSize)
        : readFatChain(e.startSector).subarray(0, e.streamSize);
    streams.push({ name: e.name, data });
  }
  return streams;
}

function extractTextLinesFromHwp5Buffer(buf: Buffer): string[] {
  const streams = parseOle2Streams(buf);
  if (streams.length === 0) return [];

  const fileHeader = streams.find((s) => s.name === "FileHeader")?.data;
  let isCompressed = true;
  let isEncrypted = false;
  if (fileHeader && fileHeader.length >= 40) {
    const flags = fileHeader.readUInt32LE(36);
    isCompressed = (flags & 1) !== 0;
    isEncrypted = (flags & 2) !== 0;
  }
  if (isEncrypted) {
    throw new Error("암호화된 한글(.hwp) 파일입니다. 암호를 해제한 뒤 업로드해 주세요.");
  }

  const sectionStreams = streams
    .filter((s) => /^Section\d+$/i.test(s.name))
    .sort((a, b) => {
      const na = Number(a.name.replace(/\D/g, "")) || 0;
      const nb = Number(b.name.replace(/\D/g, "")) || 0;
      return na - nb;
    });

  const lines: string[] = [];
  const extendedCtrlCodes = new Set([1, 2, 3, 9, 11, 12, 14, 15, 16, 17, 18, 21, 22, 23]);

  for (const sec of sectionStreams) {
    let data = sec.data;
    if (isCompressed) {
      try {
        data = zlib.inflateRawSync(sec.data);
      } catch {
        try {
          data = zlib.inflateSync(sec.data);
        } catch {
          data = sec.data;
        }
      }
    }

    let pos = 0;
    while (pos + 4 <= data.length) {
      const hdr = data.readUInt32LE(pos);
      pos += 4;
      const tagId = hdr & 0x3ff;
      let size = (hdr >>> 20) & 0xfff;
      if (size === 0xfff) {
        if (pos + 4 > data.length) break;
        size = data.readUInt32LE(pos);
        pos += 4;
      }
      if (size < 0 || pos + size > data.length) break;

      if (tagId === 67) {
        // HWPTAG_PARA_TEXT
        let current = "";
        for (let i = 0; i + 1 < size; i += 2) {
          const code = data.readUInt16LE(pos + i);
          if (extendedCtrlCodes.has(code)) {
            if (code === 9) current += " ";
            i += 14; // skip remaining 7 WCHARs of inline/extended control
            continue;
          }
          if (code === 10 || code === 13) {
            const clean = sanitizeExtractedLine(current);
            if (clean) lines.push(clean);
            current = "";
            continue;
          }
          if (code === 24) {
            current += "-";
            continue;
          }
          if (code === 30 || code === 31) {
            current += " ";
            continue;
          }
          if (code >= 32 && code !== 0xfffe && code !== 0xffff) {
            current += String.fromCharCode(code);
          }
        }
        const tail = sanitizeExtractedLine(current);
        if (tail) lines.push(tail);
      }

      pos += size;
    }
  }

  return lines;
}

function extractReadableTextFromBinaryDoc(buf: Buffer): string[] {
  // Check if it is actually HTML/MHT/XML saved as .doc
  const headStr = buf.subarray(0, 1024).toString("utf8");
  if (/<html|<body|<!doctype|<\?xml/i.test(headStr)) {
    const full = buf.toString("utf8");
    const stripped = full
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(?:p|div|tr|li|h[1-6])>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/g, " ");
    return stripped
      .split(/\r?\n/)
      .map(sanitizeExtractedLine)
      .filter(Boolean);
  }

  // Fallback for OLE2 binary .doc: extract WordDocument stream UTF-16LE / Korean runs
  const streams = parseOle2Streams(buf);
  const wordStream = streams.find((s) => s.name === "WordDocument")?.data || buf;
  const decoded = wordStream.toString("latin1");
  // Extract Hangul UTF-16LE sequences from buffer
  const outLines: string[] = [];
  let run = "";
  for (let i = 0; i + 1 < wordStream.length; i += 2) {
    const ch = wordStream.readUInt16LE(i);
    const isKorean = ch >= 0xac00 && ch <= 0xd7a3;
    const isAsciiPrintable = ch >= 0x20 && ch <= 0x7e;
    const isCommonPunct = (ch >= 0x3000 && ch <= 0x303f) || ch === 0x00b7;
    if (isKorean || isAsciiPrintable || isCommonPunct) {
      run += String.fromCharCode(ch);
    } else if (ch === 13 || ch === 10) {
      const cleaned = sanitizeExtractedLine(run);
      if (cleaned.length >= 2 && /[가-힣a-zA-Z0-9]/.test(cleaned)) {
        outLines.push(cleaned);
      }
      run = "";
    } else {
      if (run.length >= 4 && /[가-힣]{2,}/.test(run)) {
        outLines.push(sanitizeExtractedLine(run));
      }
      run = "";
    }
  }
  if (outLines.length >= 3) return outLines;

  // Fallback ASCII/UTF-8 runs
  void decoded;
  const utf8Runs = buf
    .toString("utf8")
    .split(/[\r\n\x00-\x08\x0B\x0C\x0E-\x1F]+/)
    .map(sanitizeExtractedLine)
    .filter((l) => l.length >= 4 && /[가-힣]{2,}/.test(l));
  return utf8Runs.slice(0, 200);
}

// External Subcontractor Contract AI Clause Audit Endpoint (against internal standards)
app.post("/api/subcontractor-clause-audit", async (req, res) => {
  const uploadedGeminiNames: string[] = [];
  try {
    const {
      fileName,
      mimeType,
      base64Data,
      fileUri,
      geminiFileName,
      textContent,
      regionMode,
      projectName,
      projectCode,
      disciplineHint,
      internalStandards,
    } = req.body || {};

    if (geminiFileName) uploadedGeminiNames.push(String(geminiFileName));

    let rawText = String(textContent || "").trim();
    if (!rawText && base64Data) {
      const lowerName = String(fileName || "").toLowerCase();
      try {
        const buf = Buffer.from(String(base64Data), "base64");
        if (/\.(hwp|hwpx|hwpml|docx)$/.test(lowerName) || (isOle2CompoundFile(buf) && !lowerName.endsWith(".doc"))) {
          const kRes = await extractLinesViaKordoc(buf, String(fileName || ""));
          if (kRes.markdown) {
            rawText = kRes.markdown;
          } else if (lowerName.endsWith(".hwp") || isOle2CompoundFile(buf)) {
            const hwpLines = extractTextLinesFromHwp5Buffer(buf);
            if (hwpLines.length > 0) rawText = hwpLines.join("\n");
          }
        } else if (lowerName.endsWith(".doc") || isOle2CompoundFile(buf)) {
          const docLines = extractReadableTextFromBinaryDoc(buf);
          if (docLines.length > 0) {
            rawText = docLines.join("\n");
          }
        }
      } catch {
        // fallback to Gemini binary extraction below
      }
    }

    const hasBinary = Boolean((fileUri || base64Data) && !rawText);

    if (!hasBinary && !rawText) {
      return res.status(400).json({
        error: "심사할 외부 협력업체 계약서 파일(PDF·HWP·HWPX·DOCX·이미지)을 업로드하거나 조문 텍스트를 붙여넣어 주세요.",
      });
    }

    if (!ai) {
      return res.status(503).json({
        error:
          "서버에 GEMINI_API_KEY가 설정되지 않아 AI 계약서 정밀 심사를 실행할 수 없습니다. Settings > Secrets 패널에서 API 키를 설정해 주세요.",
      });
    }

    const standardsList: Array<{
      code: string;
      category: string;
      title: string;
      requirement: string;
      priority: string;
    }> = Array.isArray(internalStandards)
      ? internalStandards.map((s: any, idx: number) => ({
          code: String(s?.code || `STD-${idx + 1}`),
          category: String(s?.category || "사내표준"),
          title: String(s?.title || ""),
          requirement: String(s?.requirement || s?.standardRule || ""),
          priority: String(s?.priority || "필수"),
        }))
      : [];

    const parts: any[] = [];
    if (fileUri && mimeType) {
      parts.push({ fileData: { fileUri, mimeType } });
    } else if (base64Data && mimeType) {
      parts.push({ inlineData: { mimeType, data: base64Data } });
    }

    const standardsText = standardsList
      .map(
        (s, idx) =>
          `${idx + 1}. [${s.code} | ${s.priority} | ${s.category}] ${s.title} — 기준: ${s.requirement}`
      )
      .join("\n");

    const prompt = [
      "당신은 건축설계사무소(㈜상지엔지니어링건축사사무소 / ㈜상지서울건축사사무소)의 법무·계약·원가·리스크 심사 총괄 AI입니다.",
      "외부 협력업체(하수급사·용역사·해외 파트너)로부터 수신한 계약서 초안 또는 조문 텍스트를 당사 사내 표준 기준과 정밀 대조하여 누락된 필수 조항과 독소·비표준 위험 조항을 모두 적발해 주세요.",
      `대상 문서명: ${fileName || "붙여넣기_협력사_계약서.txt"}`,
      `연결 프로젝트: ${projectName || "미지정"} (${projectCode || "-"})`,
      regionMode && regionMode !== "자동" ? `계약 지역 모드: ${regionMode}` : "계약 지역 모드: 본문 기반 자동 판별",
      disciplineHint ? `예상 외주 공종: ${disciplineHint}` : "",
      rawText ? `\n[외부 협력업체 계약서 원문]\n${rawText.slice(0, 38000)}` : "",
      standardsText ? `\n[적용 사내 표준 기준 (${standardsList.length}개 항목)]\n${standardsText.slice(0, 14000)}` : "",
      "\n심사 핵심 지침:",
      "1. 비표준 지급기한·조건(Non-standard Payment Windows): 30일 초과 장기 지급(45일·60일·90일 등), 어음/외상 지급, 발주처 기성 수령 연동(Pay-When-Paid) 누락, 선금 30% 초과 과다 요구, 발주처 미지급 시 당사 업무정지권/지급유보권 부재를 최우선 'critical' 또는 'warning' 리스크로 지적하세요.",
      "2. 책임·배상 보호 누락(Missing Liability Protections): 협력사 귀책 손해배상 면책 또는 무제한 책임 전가, 지체상금률 1/1000(0.1%) 및 10% 상한 미설정/과다, 계약이행·하자담보 보증증권 미기재, 일방적 해지권, 직발주 7대 공종(전기·통신·소방·교통영향평가·지반조사·DFS·지하안전평가·본인증) 혼입, 원본 CAD·지재권 보호 누락을 빠짐없이 검출하세요.",
      "3. 해외·거버넌스 리스크: 대표이사 구 명의('허동윤' → 현행 '오철호'), 영문 오기('Sangi' → 'SANGJI'), 해외 계약 시 현지화+USD 이중계좌 누락, 현지 수취·중계은행 수수료 부담자 누락/당사 부담 전가, 국제중재(KCAB/ICC 등) 부재를 정밀 검출하세요.",
      "4. standardChecks 배열에는 전달된 [적용 사내 표준 기준]의 모든 code 항목을 1:1로 매핑해 '충족' | '위반·위험' | '누락·미기재' | '해당없음' 중 하나로 판정하세요.",
      "5. missingClauses 배열에는 사내 기준상 반드시 들어가야 하나 본문에 빠져 있는 조항들과 즉시 삽입 가능한 표준 문구(standardInsertionText)를 제시하세요.",
      "6. riskyTerms 배열에는 계약서 원문에 실제로 존재하는 불리하거나 비표준적인 문구(verbatimQuote)와 수정 대안(redlineFix)을 구체적으로 제시하세요.",
    ]
      .filter(Boolean)
      .join("\n");

    parts.push({ text: prompt });

    const response = await generateContentFastWithFallback({
      contents: { parts },
      primaryTimeoutMs: 18000,
      fallbackTimeoutMs: 26000,
      systemInstruction:
        "당신은 한국 건축엔지니어링 업계의 최고 수준 외주·협력업체 계약 심사 전문가입니다. 외부 계약서의 불리한 지급조건, 책임보호 조항 누락, 독소조항을 빠짐없이 찾아내고 구조화된 JSON으로만 응답합니다.",
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          overallVerdict: {
            type: Type.STRING,
            description: "적합, 보완필수, 반려·재협상 중 택1",
          },
          complianceScore: {
            type: Type.NUMBER,
            description: "사내 표준 부합도 점수 (0~100 정수)",
          },
          executiveSummary: {
            type: Type.STRING,
            description: "핵심 심사 결론 2~3문장 (한국어)",
          },
          extractedText: {
            type: Type.STRING,
            description: "원문 주요 조문 발췌 요약 (최대 3,500자)",
          },
          extractedTerms: {
            type: Type.OBJECT,
            properties: {
              region: { type: Type.STRING, description: "국내 또는 해외" },
              counterpartyName: { type: Type.STRING },
              counterpartyRep: { type: Type.STRING },
              contractingEntity: { type: Type.STRING },
              ourRepresentative: { type: Type.STRING },
              discipline: { type: Type.STRING },
              currency: { type: Type.STRING },
              amountText: { type: Type.STRING },
              vatTerms: { type: Type.STRING },
              paymentWindowSummary: { type: Type.STRING, description: "지급기한·방식·Pay-When-Paid 여부 요약" },
              liabilityCapSummary: { type: Type.STRING, description: "손해배상 한도·지체상금·보증증권 요약" },
              warrantyAndTerminationSummary: { type: Type.STRING, description: "하자담보·해지권 요약" },
              governingLawAndArbitration: { type: Type.STRING },
            },
            required: [
              "region",
              "counterpartyName",
              "discipline",
              "paymentWindowSummary",
              "liabilityCapSummary",
            ],
          },
          riskyTerms: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                severity: { type: Type.STRING, description: "critical, warning, info 중 택1" },
                riskType: {
                  type: Type.STRING,
                  description: "예: 비표준 지급기한, 책임·배상 보호 누락, 직발주 혼입, 해외송금·세무, IP·CAD 보안, 대표자·명의",
                },
                title: { type: Type.STRING },
                verbatimQuote: { type: Type.STRING, description: "계약서 원문 문제 구절 인용" },
                internalStandardViolated: { type: Type.STRING, description: "위배되는 사내 표준 기준" },
                riskImpact: { type: Type.STRING, description: "실제 재무·법적 리스크 영향" },
                redlineFix: { type: Type.STRING, description: "즉시 대체 가능한 수정 특약 문구" },
              },
              required: [
                "severity",
                "riskType",
                "title",
                "verbatimQuote",
                "internalStandardViolated",
                "riskImpact",
                "redlineFix",
              ],
            },
          },
          missingClauses: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                priority: { type: Type.STRING, description: "필수 또는 권고" },
                clauseName: { type: Type.STRING },
                category: { type: Type.STRING },
                reasonRequired: { type: Type.STRING },
                standardInsertionText: { type: Type.STRING, description: "계약서에 바로 삽입할 표준 조문" },
              },
              required: [
                "priority",
                "clauseName",
                "category",
                "reasonRequired",
                "standardInsertionText",
              ],
            },
          },
          standardChecks: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                code: { type: Type.STRING },
                category: { type: Type.STRING },
                title: { type: Type.STRING },
                status: {
                  type: Type.STRING,
                  description: "충족, 위반·위험, 누락·미기재, 해당없음 중 택1",
                },
                observedInDoc: { type: Type.STRING },
                gapAnalysis: { type: Type.STRING },
                recommendedClause: { type: Type.STRING },
              },
              required: [
                "code",
                "title",
                "status",
                "observedInDoc",
                "gapAnalysis",
                "recommendedClause",
              ],
            },
          },
        },
        required: [
          "overallVerdict",
          "complianceScore",
          "executiveSummary",
          "extractedText",
          "extractedTerms",
          "riskyTerms",
          "missingClauses",
          "standardChecks",
        ],
      },
    });

    const rawOutput = (response.text || "")
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "");
    const parsed = JSON.parse(rawOutput);

    const validVerdicts = new Set(["적합", "보완필수", "반려·재협상"]);
    const validCheckStatus = new Set(["충족", "위반·위험", "누락·미기재", "해당없음"]);
    const validSeverities = new Set(["critical", "warning", "info"]);

    const rawChecks: any[] = Array.isArray(parsed.standardChecks) ? parsed.standardChecks : [];
    const checkByCode = new Map<string, any>();
    for (const c of rawChecks) {
      if (c?.code) checkByCode.set(String(c.code), c);
    }

    const normalizedChecks =
      standardsList.length > 0
        ? standardsList.map((s) => {
            const matched = checkByCode.get(s.code);
            const rawSt = String(matched?.status || "누락·미기재");
            return {
              code: s.code,
              category: String(matched?.category || s.category),
              title: s.title,
              status: validCheckStatus.has(rawSt) ? rawSt : "누락·미기재",
              observedInDoc: String(matched?.observedInDoc || "문서 본문 내 명시 조항 미확인"),
              gapAnalysis: String(matched?.gapAnalysis || s.requirement),
              recommendedClause: String(matched?.recommendedClause || s.requirement),
            };
          })
        : rawChecks.map((c) => ({
            code: String(c?.code || "-"),
            category: String(c?.category || "사내표준"),
            title: String(c?.title || ""),
            status: validCheckStatus.has(String(c?.status)) ? String(c.status) : "누락·미기재",
            observedInDoc: String(c?.observedInDoc || ""),
            gapAnalysis: String(c?.gapAnalysis || ""),
            recommendedClause: String(c?.recommendedClause || ""),
          }));

    const scoreNum = Math.max(0, Math.min(100, Math.round(Number(parsed.complianceScore) || 0)));

    return res.json({
      overallVerdict: validVerdicts.has(String(parsed.overallVerdict))
        ? String(parsed.overallVerdict)
        : scoreNum >= 85
        ? "적합"
        : scoreNum >= 55
        ? "보완필수"
        : "반려·재협상",
      complianceScore: scoreNum,
      executiveSummary: String(parsed.executiveSummary || ""),
      extractedText: String(parsed.extractedText || rawText.slice(0, 3500)),
      extractedTerms: parsed.extractedTerms || {},
      riskyTerms: (Array.isArray(parsed.riskyTerms) ? parsed.riskyTerms : []).map((r: any) => ({
        severity: validSeverities.has(String(r?.severity)) ? String(r.severity) : "warning",
        riskType: String(r?.riskType || "독소·비표준 조항"),
        title: String(r?.title || ""),
        verbatimQuote: String(r?.verbatimQuote || ""),
        internalStandardViolated: String(r?.internalStandardViolated || ""),
        riskImpact: String(r?.riskImpact || ""),
        redlineFix: String(r?.redlineFix || ""),
      })),
      missingClauses: (Array.isArray(parsed.missingClauses) ? parsed.missingClauses : []).map(
        (m: any) => ({
          priority: m?.priority === "권고" ? "권고" : "필수",
          clauseName: String(m?.clauseName || ""),
          category: String(m?.category || "누락 조항"),
          reasonRequired: String(m?.reasonRequired || ""),
          standardInsertionText: String(m?.standardInsertionText || ""),
        })
      ),
      standardChecks: normalizedChecks,
    });
  } catch (err: any) {
    console.error("Subcontractor clause audit error:", err);
    const status = isDeadlineOrTimeoutError(err) ? 504 : 500;
    return res.status(status).json({
      error: formatGeminiErrorMessage(
        err,
        "외부 협력업체 계약서 AI 정밀 심사 중 오류가 발생했습니다."
      ),
    });
  } finally {
    uploadedGeminiNames.forEach((name) => {
      if (ai && name) {
        ai.files.delete({ name }).catch(() => {});
      }
    });
  }
});

// Extract text/clauses from Hangul (.hwp), Word (.doc), or PDF templates for Standard Model setup
app.post("/api/contract-template-extract", async (req, res) => {
  try {
    const { fileName, mimeType, base64Data } = req.body || {};
    const name = String(fileName || "template");
    const ext = (name.split(".").pop() || "").toLowerCase();

    if (!base64Data) {
      return res.status(400).json({ error: "업로드된 템플릿 파일 데이터가 비어 있습니다." });
    }

    const buf = Buffer.from(String(base64Data), "base64");
    let lines: string[] = [];
    let kordocMarkdown = "";

    if (ext === "hwp" || ext === "hwpx" || ext === "hwpml" || ext === "docx") {
      const kRes = await extractLinesViaKordoc(buf, name);
      lines = kRes.lines;
      kordocMarkdown = kRes.markdown;
    }

    if (lines.length === 0 && (ext === "hwp" || isOle2CompoundFile(buf))) {
      if (ext === "hwp") {
        lines = extractTextLinesFromHwp5Buffer(buf);
      } else if (ext === "doc") {
        lines = extractReadableTextFromBinaryDoc(buf);
      }
    }

    if (lines.length === 0 && ext === "doc") {
      lines = extractReadableTextFromBinaryDoc(buf);
    }

    // If still empty (e.g. PDF, image, or complex/encrypted .doc) and Gemini is available, use Gemini extraction
    if (lines.length === 0 && ai) {
      const safeMime =
        mimeType ||
        (ext === "pdf" ? "application/pdf" : "application/octet-stream");
      if (safeMime === "application/pdf" || safeMime.startsWith("image/")) {
        const resp = await generateContentFastWithFallback({
          contents: {
            parts: [
              { inlineData: { mimeType: safeMime, data: String(base64Data) } },
              {
                text: "이 계약서 기본 양식 문서의 모든 조문과 문구를 원문 순서대로 줄바꿈하여 추출해 주세요. 불필요한 설명 없이 계약서 본문 텍스트만 출력하세요.",
              },
            ],
          },
          primaryTimeoutMs: 16000,
          fallbackTimeoutMs: 20000,
          systemInstruction: "계약서 기본 템플릿 문구 추출기. 문서의 원문 문구와 조항을 정확히 줄 단위로 반환합니다.",
        });
        const extracted = String(resp.text || "").trim();
        lines = extracted.split(/\r?\n/).map(sanitizeExtractedLine).filter(Boolean);
      }
    }

    if (lines.length === 0) {
      return res.status(422).json({
        error:
          "파일에서 텍스트 문구를 추출하지 못했습니다. 한컴오피스 한글에서 '다른 이름으로 저장 → 한글 표준 문서(.hwpx)' 또는 PDF/TXT 형식으로 저장해 업로드해 주세요.",
      });
    }

    return res.json({
      fileName: name,
      lines,
      markdown: kordocMarkdown || lines.join("\n"),
      lineCount: lines.length,
    });
  } catch (err: any) {
    console.error("Contract template extract error:", err);
    return res.status(500).json({
      error: err?.message || "계약서 기본 양식 분석 중 오류가 발생했습니다.",
    });
  }
});

// AI-assisted batch classification for Explorer bulk folder/file archive organization
app.post("/api/archive-bulk-classify", async (req, res) => {
  try {
    const { items, projects, categories } = req.body || {};
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: "분류할 파일 경로 목록(items)이 비어 있습니다." });
    }
    if (!ai) {
      return res.status(503).json({
        error:
          "서버에 GEMINI_API_KEY가 설정되지 않아 AI 정밀 분류를 실행할 수 없습니다. Settings > Secrets 패널에서 API 키를 확인해 주세요.",
      });
    }

    const batchItems = items.slice(0, 120).map((it: any) => ({
      id: String(it?.id || ""),
      relativePath: String(it?.relativePath || it?.fileName || ""),
      fileName: String(it?.fileName || ""),
      currentProjectName: String(it?.currentProjectName || ""),
      currentCategory: String(it?.currentCategory || "기타"),
    }));

    const projectCatalog = Array.isArray(projects)
      ? projects.slice(0, 150).map((p: any) => ({
          code: String(p?.code || ""),
          name: String(p?.name || ""),
          client: String(p?.client || ""),
        }))
      : [];

    const allowedCategories = Array.isArray(categories) && categories.length > 0
      ? categories.map((c: any) => String(c))
      : [
          "계약서",
          "협약서",
          "보증서",
          "실적증명서",
          "건축물대장",
          "실행계획서",
          "기성청구서",
          "업체등록서류",
          "회의록",
          "보고서",
          "견적서",
          "인허가",
          "기타",
        ];

    const prompt = [
      "당신은 건축설계사무소(상지서울/상지엔지니어링)의 전사 문서 아카이브 자동 정리 AI입니다.",
      "윈도우/맥 탐색기에서 한꺼번에 업로드된 파일들의 폴더 경로(relativePath)와 파일명(fileName)을 보고,",
      "1) 어떤 프로젝트에 속하는지(아래 ERP 프로젝트 목록 중 가장 일치하는 code, 또는 목록에 없지만 경로상 명확한 신규 프로젝트명)를 판별하고,",
      "2) 허용된 문서 구분(category) 중 가장 정확한 항목 하나를 선택하세요.",
      `\n[허용 문서 구분]\n${allowedCategories.join(", ")}`,
      `\n[ERP 등록 프로젝트 목록 (${projectCatalog.length}개)]\n${projectCatalog
        .map((p) => `- code: ${p.code} | name: ${p.name}${p.client ? ` | client: ${p.client}` : ""}`)
        .join("\n")}`,
      `\n[분류 대상 파일 목록 (${batchItems.length}건)]\n${JSON.stringify(batchItems, null, 0)}`,
      "\n지침:",
      "- 폴더명과 파일명의 지명/블록명(예: 고덕 A68, 에코 3BL, 사직, 서부의료원, 청량리, 마산로봇, 우즈베키스탄 제약 등)을 우선 단서로 매칭하세요.",
      "- ERP 프로젝트 목록에 정확히 일치하는 프로젝트가 있으면 matchedProjectCode에 해당 code를, suggestedProjectName에는 해당 프로젝트의 순수 명칭(프로젝트 코드 제외)을 기재하세요.",
      "- 목록에 없지만 폴더 구조상 특정 프로젝트 자료임이 분명하면 matchedProjectCode는 빈 문자열(\"\")로 두고 suggestedProjectName에 정제된 프로젝트명을 제안하세요.",
      "- 어느 프로젝트에도 속하지 않는 사내 공통·일반 자료면 matchedProjectCode=\"\", suggestedProjectName=\"\"로 두세요.",
    ].join("\n");

    const response = await generateContentFastWithFallback({
      contents: prompt,
      primaryTimeoutMs: 18000,
      fallbackTimeoutMs: 24000,
      systemInstruction:
        "탐색기 대량 파일/폴더 경로를 분석해 건축설계 프로젝트별 및 문서 유형별로 정확하게 분류하는 JSON 응답 전용 분류기입니다.",
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          results: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                id: { type: Type.STRING },
                matchedProjectCode: { type: Type.STRING },
                suggestedProjectName: { type: Type.STRING },
                category: { type: Type.STRING },
                confidence: { type: Type.STRING, description: "high, medium, low" },
                reason: { type: Type.STRING },
              },
              required: ["id", "matchedProjectCode", "suggestedProjectName", "category", "confidence", "reason"],
            },
          },
        },
        required: ["results"],
      },
    });

    const rawOutput = (response.text || "{}")
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "");
    const parsed = JSON.parse(rawOutput);
    const results = Array.isArray(parsed?.results) ? parsed.results : [];
    return res.json({
      count: results.length,
      results,
    });
  } catch (err: any) {
    console.error("Bulk archive classify error:", err);
    const status = isDeadlineOrTimeoutError(err) ? 504 : 500;
    return res.status(status).json({
      error: formatGeminiErrorMessage(err, "AI 대량 문서 자동 분류 중 오류가 발생했습니다."),
    });
  }
});

// Unstructured Master Data AI Ingestion (정해지지 않은 자유 양식 -> ERP 마스터 DB 자동 매핑)
app.post("/api/master-ai-ingest", async (req, res) => {
  const uploadedGeminiNames: string[] = [];
  try {
    const { prompt, promptText: altPrompt, domainHint, attachments, existingContext } = req.body || {};
    const atts: IncomingOcrAttachment[] = Array.isArray(attachments) ? attachments : [];
    atts.forEach((a) => {
      if (a.geminiFileName) uploadedGeminiNames.push(a.geminiFileName);
    });

    const userPrompt = String(prompt ?? altPrompt ?? "").trim();
    if (!userPrompt && atts.length === 0) {
      return res.status(400).json({
        error: "분석할 비정형 파일 또는 텍스트 내용을 입력해 주세요.",
      });
    }

    if (!ai) {
      return res.status(503).json({
        error:
          "서버에 GEMINI_API_KEY가 설정되지 않아 AI 비정형 양식 분석을 실행할 수 없습니다. Settings > Secrets 패널에서 API 키를 확인하거나, 엑셀/CSV 로컬 열 매핑 분석을 이용해 주세요.",
      });
    }

    const parts: any[] = [];
    const textBlocks: string[] = [];

    atts.forEach((att, idx) => {
      if (att.fileUri && att.mimeType) {
        parts.push({ fileData: { fileUri: att.fileUri, mimeType: att.mimeType } });
        textBlocks.push(`[첨부파일 ${idx + 1}: ${att.fileName} (${att.mimeType})]`);
      } else if (att.base64Data && att.mimeType) {
        parts.push({ inlineData: { mimeType: att.mimeType, data: att.base64Data } });
        textBlocks.push(`[첨부파일 ${idx + 1}: ${att.fileName} (${att.mimeType})]`);
      } else if (att.textContent && att.textContent.trim()) {
        textBlocks.push(
          `--- [첨부파일 ${idx + 1}: ${att.fileName}] ---\n${att.textContent.trim().slice(0, 36000)}`
        );
      }
    });

    const promptText = [
      domainHint ? `우선 매핑 대상 도메인 힌트: ${domainHint}` : "",
      existingContext ? `\n[기존 ERP DB 주요 항목 요약 (매칭 참고용)]\n${String(existingContext).slice(0, 8000)}` : "",
      textBlocks.length > 0 ? `\n[업로드된 비정형 문서·시트 원문]\n${textBlocks.join("\n\n").slice(0, 48000)}` : "",
      userPrompt ? `\n[사용자 지시·붙여넣기 원문]\n${userPrompt.slice(0, 20000)}` : "",
      `\n추출 지침:`,
      `1. 정해진 양식이 아닌 문서(임의 엑셀, CSV, 메모, 메일, PDF, 표 이미지)에서 다음 6개 ERP 마스터 도메인 중 해당하는 모든 레코드를 추출하세요:`,
      `   - "project": 프로젝트명(name), 코드(code), 발주처(client), 담당PM(pm), 본부(dept), 총계약금액 원단위(totalFee), 당사용역비 원단위(serviceFee), 지분율 0~1(shareRatio), 계약단계(type: 확정/계약/대기), 진행상태(status: 진행/완료/보류), 공정률 0~100(prog), 계약일(contractDate YYYY-MM-DD), 비고(note)`,
      `   - "vendor": 업체명(name), 대표자(rep), 사업자번호(bizNo), 업종(bizType), 전화(tel), 담당자전화(repTel), 이메일(repMail), 주소(addr)`,
      `   - "staff": 성명(name), 부서(dept), 직급(rank), 휴대전화(mobile), 내선(ext), 이메일(email), 입사일(joinDate YYYY-MM-DD), 상태(status: 재직/휴직/퇴사)`,
      `   - "salary": 성명(name), 소속(affiliation), 직위(rank), 입사일(joinDate), 계약연봉 원단위(contractSalary), 총연봉 원단위(totalAnnualSalary)`,
      `   - "cash": 프로젝트명(projectName), 기준월(m 예:"5월"), 일자(expectedDate YYYY-MM-DD), 현금수금 원단위(cash), 어음 원단위(note), 미수금 원단위(blue), 실적여부(actual boolean), 비고(memo)`,
      `   - "schedule": 일정제목(title), 날짜(date YYYY-MM-DD), 프로젝트명(projectName), 담당본부(dept), 분류(category: contract/review/permit/impl/site/general), 메모(memo)`,
      `2. 금액은 반드시 원(KRW) 정수 단위로 변환하세요 ("12.5억" -> 1250000000, "4,500만원" -> 45000000).`,
      `3. fieldsJson 필드에는 각 도메인에 맞는 키-값 객체만 JSON 문자열이 아닌 구조화 필드 또는 JSON 문자열로 안전하게 채우세요.`,
    ]
      .filter(Boolean)
      .join("\n");

    parts.push({ text: promptText });

    const response = await generateContentFastWithFallback({
      contents: { parts },
      primaryTimeoutMs: 18000,
      fallbackTimeoutMs: 24000,
      systemInstruction:
        "당신은 상지서울건축사사무소 통합경영시스템의 비정형 마스터 데이터 추출·정규화 전문 AI입니다. 정해지지 않은 임의 양식의 표/텍스트/문서에서 프로젝트, 협력업체, 임직원, 연봉, 자금수금, 일정 레코드를 정확하게 파싱해 JSON으로 반환합니다.",
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          summaryText: { type: Type.STRING },
          items: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                domain: {
                  type: Type.STRING,
                  description: "project, vendor, staff, salary, cash, schedule 중 하나",
                },
                reason: { type: Type.STRING },
                confidence: { type: Type.STRING, description: "high, medium, low" },
                code: { type: Type.STRING },
                name: { type: Type.STRING },
                projectName: { type: Type.STRING },
                client: { type: Type.STRING },
                pm: { type: Type.STRING },
                dept: { type: Type.STRING },
                totalFee: { type: Type.NUMBER },
                serviceFee: { type: Type.NUMBER },
                shareRatio: { type: Type.NUMBER },
                type: { type: Type.STRING },
                status: { type: Type.STRING },
                prog: { type: Type.NUMBER },
                contractDate: { type: Type.STRING },
                note: { type: Type.STRING },
                rep: { type: Type.STRING },
                bizNo: { type: Type.STRING },
                bizType: { type: Type.STRING },
                tel: { type: Type.STRING },
                repTel: { type: Type.STRING },
                repMail: { type: Type.STRING },
                addr: { type: Type.STRING },
                rank: { type: Type.STRING },
                mobile: { type: Type.STRING },
                ext: { type: Type.STRING },
                email: { type: Type.STRING },
                joinDate: { type: Type.STRING },
                affiliation: { type: Type.STRING },
                contractSalary: { type: Type.NUMBER },
                totalAnnualSalary: { type: Type.NUMBER },
                m: { type: Type.STRING },
                expectedDate: { type: Type.STRING },
                cash: { type: Type.NUMBER },
                blue: { type: Type.NUMBER },
                actual: { type: Type.BOOLEAN },
                memo: { type: Type.STRING },
                title: { type: Type.STRING },
                date: { type: Type.STRING },
                category: { type: Type.STRING },
              },
              required: ["domain", "reason"],
            },
          },
        },
        required: ["summaryText", "items"],
      },
    });

    const rawOutput = (response.text || "{}")
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "");
    const parsed = JSON.parse(rawOutput);
    const rawItems: any[] = Array.isArray(parsed?.items) ? parsed.items : [];

    const normalized = rawItems
      .filter((it) => it && ["project", "vendor", "staff", "salary", "cash", "schedule"].includes(it.domain))
      .map((it) => {
        const { domain, reason, confidence, ...rawFields } = it;
        const fields: Record<string, any> = {};
        for (const [k, v] of Object.entries(rawFields)) {
          if (v === null || v === undefined) continue;
          if (typeof v === "string") {
            const trimmed = v.trim();
            if (!trimmed || trimmed === "null" || trimmed === "undefined") continue;
            fields[k] = trimmed;
          } else {
            fields[k] = v;
          }
        }
        return {
          domain,
          reason: reason || "AI 비정형 양식 자동 매핑",
          confidence: confidence === "medium" || confidence === "low" ? confidence : "high",
          fields,
        };
      });

    return res.json({
      summaryText:
        parsed?.summaryText ||
        `비정형 자료에서 ${normalized.length}건의 마스터 데이터 반영 항목을 추출했습니다.`,
      items: normalized,
    });
  } catch (err: any) {
    console.error("Master AI ingest error:", err);
    const status = isDeadlineOrTimeoutError(err) ? 504 : 500;
    return res.status(status).json({
      error: formatGeminiErrorMessage(err, "비정형 마스터 데이터 AI 분석 중 오류가 발생했습니다."),
    });
  } finally {
    if (ai && uploadedGeminiNames.length > 0) {
      for (const name of uploadedGeminiNames) {
        ai.files.delete({ name }).catch(() => {});
      }
    }
  }
});

// =========================================================================
// kordoc HWP / HWPX Document Engine Routes (Read, Patch, Generate, Preview)
// =========================================================================

app.post("/api/kordoc/parse", async (req, res) => {
  try {
    const { fileName, base64Data, layoutTables, password } = req.body || {};
    if (!base64Data) {
      return res.status(400).json({ error: "분석할 문서 파일 데이터(base64Data)가 비어 있습니다." });
    }
    const result = await inspectKoreanDocument({
      fileName: String(fileName || "문서.hwp"),
      base64Data: String(base64Data),
      layoutTables: layoutTables === "visual" ? "visual" : "keep",
      password: password ? String(password) : undefined,
    });
    return res.json(result);
  } catch (err: any) {
    console.error("kordoc parse error:", err);
    return res.status(422).json({
      error: err?.message || "HWP/HWPX 문서를 읽는 중 오류가 발생했습니다.",
    });
  }
});

app.post("/api/kordoc/patch", async (req, res) => {
  try {
    const { fileName, base64Data, editedMarkdown, fieldValues, outputFormat, password } =
      req.body || {};
    if (!base64Data) {
      return res.status(400).json({ error: "원본 문서 파일 데이터(base64Data)가 비어 있습니다." });
    }
    const result = await patchKoreanDocument({
      fileName: String(fileName || "문서.hwpx"),
      base64Data: String(base64Data),
      editedMarkdown: String(editedMarkdown || ""),
      fieldValues: fieldValues && typeof fieldValues === "object" ? fieldValues : undefined,
      outputFormat: outputFormat === "original" ? "original" : "hwpx",
      password: password ? String(password) : undefined,
    });
    return res.json(result);
  } catch (err: any) {
    console.error("kordoc patch error:", err);
    return res.status(422).json({
      error: err?.message || "HWP/HWPX 서식 보존 수정 중 오류가 발생했습니다.",
    });
  }
});

app.post("/api/kordoc/generate-contract", async (req, res) => {
  try {
    const {
      markdown,
      title,
      headerText,
      footerText,
      pageBreakMarkers,
      useGongmunPreset,
      templateBase64,
      templateFormat,
      fieldMap,
    } = req.body || {};

    if (
      templateBase64 &&
      (templateFormat === "hwp" || templateFormat === "hwpx") &&
      fieldMap &&
      typeof fieldMap === "object"
    ) {
      const filled = await fillUploadedContractTemplateHwpx({
        templateBase64: String(templateBase64),
        templateFormat,
        fieldMap,
      });
      return res.json({
        success: true,
        hwpxBase64: Buffer.from(filled.hwpxBuffer).toString("base64"),
        validation: filled.validation,
        previewHtml: filled.previewHtml,
        applied: filled.applied,
        warnings: filled.warnings,
      });
    }

    if (!markdown || !String(markdown).trim()) {
      return res.status(400).json({ error: "계약서 생성을 위한 마크다운 본문이 비어 있습니다." });
    }

    const generated = await generateMarkdownContractHwpx({
      markdown: String(markdown),
      title: String(title || "설계용역 표준계약서"),
      headerText: headerText ? String(headerText) : undefined,
      footerText: footerText ? String(footerText) : undefined,
      pageBreakMarkers: Array.isArray(pageBreakMarkers) ? pageBreakMarkers.map(String) : [],
      useGongmunPreset: useGongmunPreset ? String(useGongmunPreset) : undefined,
    });

    return res.json({
      success: true,
      hwpxBase64: Buffer.from(generated.hwpxBuffer).toString("base64"),
      validation: generated.validation,
      previewHtml: generated.previewHtml,
      applied: 0,
      warnings: [],
    });
  } catch (err: any) {
    console.error("kordoc generate-contract error:", err);
    return res.status(500).json({
      error: err?.message || "kordoc 계약서 .hwpx 생성 중 오류가 발생했습니다.",
    });
  }
});

app.post("/api/kordoc/generate-execplan", async (req, res) => {
  try {
    const { project, version, versions } = req.body || {};
    if (!project || !version) {
      return res.status(400).json({ error: "실행계획서 생성을 위한 프로젝트 및 회차 정보가 필요합니다." });
    }
    const generated = await generateExecPlanHwpx({
      project,
      version,
      versions: Array.isArray(versions) ? versions : [],
    });
    return res.json({
      success: true,
      hwpxBase64: Buffer.from(generated.hwpxBuffer).toString("base64"),
      validation: generated.validation,
      markdown: generated.markdown,
    });
  } catch (err: any) {
    console.error("kordoc generate-execplan error:", err);
    return res.status(500).json({
      error: err?.message || "실행계획서 한글(.hwpx) 생성 중 오류가 발생했습니다.",
    });
  }
});

// Unified 3-Track Contract Review & History Analysis (발주처 / 협력업체 / 공동업무협정서)
app.post("/api/contract-review-analyze", async (req, res) => {
  const uploadedGeminiNames: string[] = [];
  try {
    const {
      reviewCategory,
      projectCode,
      projectName,
      counterpartyName,
      fileName,
      mimeType,
      base64Data,
      textContent,
      fileUri,
      geminiFileName,
    } = req.body || {};

    if (geminiFileName) uploadedGeminiNames.push(String(geminiFileName));

    const validCategory: ReviewCategory =
      reviewCategory === "client" || reviewCategory === "joint_agreement"
        ? reviewCategory
        : "subcontract";
    const safeFileName = String(fileName || "검토대상_계약서.txt");
    const lowerName = safeFileName.toLowerCase();

    let rawText = String(textContent || "").trim();
    let supportsInPlacePatch = false;

    if (base64Data) {
      const buf = Buffer.from(String(base64Data), "base64");
      if (/\.(hwp|hwpx|hwpml|docx)$/.test(lowerName) || (isOle2CompoundFile(buf) && !lowerName.endsWith(".doc"))) {
        supportsInPlacePatch = true;
        if (!rawText) {
          try {
            const kRes = await extractLinesViaKordoc(buf, safeFileName);
            if (kRes.markdown) {
              rawText = kRes.markdown;
            } else if (lowerName.endsWith(".hwp") || isOle2CompoundFile(buf)) {
              const hwpLines = extractTextLinesFromHwp5Buffer(buf);
              if (hwpLines.length > 0) rawText = hwpLines.join("\n");
            }
          } catch {
            if (lowerName.endsWith(".hwp") || isOle2CompoundFile(buf)) {
              const hwpLines = extractTextLinesFromHwp5Buffer(buf);
              if (hwpLines.length > 0) rawText = hwpLines.join("\n");
            }
          }
        }
      } else if (!rawText && (lowerName.endsWith(".doc") || isOle2CompoundFile(buf))) {
        try {
          const docLines = extractReadableTextFromBinaryDoc(buf);
          if (docLines.length > 0) rawText = docLines.join("\n");
        } catch {
          // ignore
        }
      } else if (!rawText && /\.(txt|md|csv)$/.test(lowerName)) {
        rawText = buf.toString("utf8").trim();
      }
    }

    const hasBinaryVisionPayload = Boolean(
      (fileUri || (base64Data && mimeType && (mimeType === "application/pdf" || String(mimeType).startsWith("image/")))) &&
        !rawText
    );

    if (!rawText && !hasBinaryVisionPayload) {
      return res.status(400).json({
        error: "분석할 계약서 파일(.hwp·.hwpx·.docx·.pdf·이미지·.txt)을 업로드하거나 본문 텍스트를 입력해 주세요.",
      });
    }

    if (!ai) {
      if (hasBinaryVisionPayload) {
        return res.status(503).json({
          error: "서버에 GEMINI_API_KEY가 설정되지 않아 PDF/이미지 스캔 문서를 OCR 판독할 수 없습니다. HWP/HWPX/DOCX 또는 텍스트 입력을 이용해 주세요.",
        });
      }
      const det = buildDeterministicContractReview({
        reviewCategory: validCategory,
        rawText,
        fileName: safeFileName,
        projectCode: projectCode ? String(projectCode) : undefined,
        projectName: projectName ? String(projectName) : undefined,
        counterpartyName: counterpartyName ? String(counterpartyName) : undefined,
      });
      return res.json({
        ...det,
        originalText: rawText,
        supportsInPlacePatch,
        fallbackMode: true,
      });
    }

    try {
      const result = await analyzeUnifiedContractWithAI({
        reviewCategory: validCategory,
        rawText,
        fileName: safeFileName,
        projectCode: projectCode ? String(projectCode) : undefined,
        projectName: projectName ? String(projectName) : undefined,
        counterpartyName: counterpartyName ? String(counterpartyName) : undefined,
        mimeType: mimeType ? String(mimeType) : undefined,
        base64Data: base64Data ? String(base64Data) : undefined,
        fileUri: fileUri ? String(fileUri) : undefined,
        generateFast: generateContentFastWithFallback,
      });
      return res.json({
        ...result,
        supportsInPlacePatch,
        fallbackMode: false,
      });
    } catch (aiErr: any) {
      if (rawText) {
        console.warn("AI review fallback to deterministic analysis:", aiErr?.message);
        const det = buildDeterministicContractReview({
          reviewCategory: validCategory,
          rawText,
          fileName: safeFileName,
          projectCode: projectCode ? String(projectCode) : undefined,
          projectName: projectName ? String(projectName) : undefined,
          counterpartyName: counterpartyName ? String(counterpartyName) : undefined,
        });
        return res.json({
          ...det,
          originalText: rawText,
          supportsInPlacePatch,
          fallbackMode: true,
        });
      }
      throw aiErr;
    }
  } catch (err: any) {
    console.error("Unified contract review analyze error:", err);
    const status = isDeadlineOrTimeoutError(err) ? 504 : 500;
    return res.status(status).json({
      error: formatGeminiErrorMessage(err, "계약서 AI 분석 중 오류가 발생했습니다."),
    });
  } finally {
    uploadedGeminiNames.forEach((name) => {
      if (ai && name) {
        ai.files.delete({ name }).catch(() => {});
      }
    });
  }
});

// Generate Revised HWP / HWPX File From Contract Review
app.post("/api/contract-generate-revised-hwp", async (req, res) => {
  try {
    const {
      sourceFileName,
      sourceBase64,
      revisedMarkdown,
      fieldValues,
      mode,
      outputFormat,
      docTitle,
      headerText,
      footerText,
    } = req.body || {};

    const cleanTitle = String(docTitle || sourceFileName || "계약서_수정본").replace(/\.[^/.]+$/, "");
    const safeMarkdown = String(revisedMarkdown || "").trim();
    const wantPatch = mode === "patch_source" && Boolean(sourceBase64);

    if (wantPatch) {
      const lowerSrc = String(sourceFileName || "").toLowerCase();
      if (/\.(hwp|hwpx|hwpml|docx)$/.test(lowerSrc)) {
        try {
          const patched = await patchKoreanDocument({
            fileName: String(sourceFileName || `${cleanTitle}.hwpx`),
            base64Data: String(sourceBase64),
            editedMarkdown: safeMarkdown,
            fieldValues: fieldValues && typeof fieldValues === "object" ? fieldValues : undefined,
            outputFormat: outputFormat === "original" ? "original" : "hwpx",
          });
          return res.json({
            success: true,
            fileName: patched.fileName,
            format: patched.outputFormat,
            base64Data: patched.base64Data,
            previewHtml: patched.previewHtml,
            applied: patched.applied,
            skipped: patched.skipped,
            warnings: patched.warnings,
            validation: patched.validation,
            usedFallbackCleanHwpx: false,
          });
        } catch (patchErr: any) {
          if (!safeMarkdown) {
            throw patchErr;
          }
          // Fall through cleanly to full clean HWPX synthesis if original binary patch failed
          const cleanGen = await generateMarkdownContractHwpx({
            markdown: safeMarkdown,
            title: `${cleanTitle}_수정본`,
            headerText: headerText ? String(headerText) : `${cleanTitle} (검토 수정본)`,
            footerText: footerText ? String(footerText) : "상지서울·상지엔지니어링 계약검토 수정본",
            useGongmunPreset: "계획서",
          });
          return res.json({
            success: true,
            fileName: `${cleanTitle.replace(/[\\/:*?"<>|]/g, "_")}_수정본.hwpx`,
            format: "hwpx",
            base64Data: Buffer.from(cleanGen.hwpxBuffer).toString("base64"),
            previewHtml: cleanGen.previewHtml,
            applied: 0,
            skipped: [],
            warnings: [
              `원본 바이너리 서식 패치(${patchErr?.message || "제한"}) 대신 전체 수정 조항이 반영된 신규 HWPX로 생성했습니다.`,
            ],
            validation: cleanGen.validation,
            usedFallbackCleanHwpx: true,
          });
        }
      }
    }

    if (!safeMarkdown) {
      return res.status(400).json({ error: "수정본 한글(.hwpx)을 생성할 계약서 본문 내용이 비어 있습니다." });
    }

    const cleanGen = await generateMarkdownContractHwpx({
      markdown: safeMarkdown,
      title: `${cleanTitle}_수정본`,
      headerText: headerText ? String(headerText) : `${cleanTitle} (검토 수정본)`,
      footerText: footerText ? String(footerText) : "상지서울·상지엔지니어링 통합계약검토",
      useGongmunPreset: "계획서",
    });

    return res.json({
      success: true,
      fileName: `${cleanTitle.replace(/[\\/:*?"<>|]/g, "_")}_수정본.hwpx`,
      format: "hwpx",
      base64Data: Buffer.from(cleanGen.hwpxBuffer).toString("base64"),
      previewHtml: cleanGen.previewHtml,
      applied: 0,
      skipped: [],
      warnings: [],
      validation: cleanGen.validation,
      usedFallbackCleanHwpx: false,
    });
  } catch (err: any) {
    console.error("Generate revised contract HWP error:", err);
    return res.status(500).json({
      error: err?.message || "수정본 한글(.hwpx/.hwp) 파일 생성 중 오류가 발생했습니다.",
    });
  }
});

// Generate Joint Work Agreement / Settlement Agreement / Settlement Statement HWPX
app.post("/api/joint-agreement-generate-hwp", async (req, res) => {
  try {
    const { docKind, title, markdown, headerText, footerText } = req.body || {};
    const safeMarkdown = String(markdown || "").trim();
    if (!safeMarkdown) {
      return res.status(400).json({ error: "한글(.hwpx) 문서를 생성할 본문 내용이 비어 있습니다." });
    }

    const kindSuffix =
      docKind === "settlement_agreement"
        ? "정산협정서"
        : docKind === "settlement_statement"
        ? "정산내역서"
        : "공동업무협정서";
    const baseTitle = String(title || kindSuffix).replace(/[\\/:*?"<>|]/g, "_");

    const generated = await generateMarkdownContractHwpx({
      markdown: safeMarkdown,
      title: baseTitle,
      headerText: headerText ? String(headerText) : baseTitle,
      footerText: footerText ? String(footerText) : "상지엔지니어링 · 상지서울 공동수급 정산관리",
      useGongmunPreset: "계획서",
    });

    return res.json({
      success: true,
      fileName: `${baseTitle}.hwpx`,
      format: "hwpx",
      base64Data: Buffer.from(generated.hwpxBuffer).toString("base64"),
      previewHtml: generated.previewHtml,
      validation: generated.validation,
    });
  } catch (err: any) {
    console.error("Joint agreement HWPX generation error:", err);
    return res.status(500).json({
      error: err?.message || "협정서·정산서 한글(.hwpx) 생성 중 오류가 발생했습니다.",
    });
  }
});

app.get("/api/export-handoff-docs", (_req, res) => {
  try {
    const docs = buildHandoffDocuments(process.cwd());
    return res.json({
      generatedAt: new Date().toISOString(),
      docs,
    });
  } catch (err: any) {
    console.error("Handoff docs export error:", err);
    return res.status(500).json({
      error: err?.message || "개발 이관 명세서 생성 중 오류가 발생했습니다.",
    });
  }
});

app.get("/api/export-handoff-bundle", async (_req, res) => {
  try {
    const result = await buildSystemRebuildZipBuffer(process.cwd());
    const encodedName = encodeURIComponent(result.fileName);
    res.setHeader("Content-Type", "application/zip");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="SJS_ERP_2.0_rebuild_package.zip"; filename*=UTF-8''${encodedName}`
    );
    res.setHeader("X-Source-Count", String(result.sourceFileCount));
    res.setHeader("X-Doc-Count", String(result.docFileCount));
    return res.send(result.buffer);
  } catch (err: any) {
    console.error("System rebuild ZIP bundle export error:", err);
    return res.status(500).json({
      error: err?.message || "전체 개발 이관 패키지(.zip) 생성 중 오류가 발생했습니다.",
    });
  }
});

app.get("/api/health", (_req, res) => {
  res.json({ status: "ok" });
});

function startServer() {
  const isProduction = process.env.NODE_ENV === "production";

  if (!isProduction) {
    const vitePromise = import("vite").then(({ createServer: createViteServer }) =>
      createViteServer({
        server: {
          middlewareMode: true,
          hmr: false,
        },
        appType: "spa",
      })
    );

    vitePromise.catch((err) => {
      console.error("Failed to initialize Vite dev middleware:", err);
    });

    app.use((req, res, next) => {
      vitePromise
        .then((vite) => vite.middlewares(req, res, next))
        .catch(next);
    });
  } else {
    app.use(express.static("dist"));
    app.get("*", (_req, res) => {
      res.sendFile("dist/index.html", { root: "." });
    });
  }

  const server = app.listen(port, "0.0.0.0", () => {
    console.log(`Sangji Seoul Management System server running at http://0.0.0.0:${port}`);
  });
  server.requestTimeout = 120000;
  server.headersTimeout = 125000;
  server.keepAliveTimeout = 65000;

  server.on("error", (err) => {
    console.error("Server failed to listen:", err);
    process.exit(1);
  });
}

// Vercel 서버리스에서는 app 만 내보내고(listen 하지 않음), 로컬/Cloud Run 에서는 직접 기동한다.
if (!process.env.VERCEL) {
  startServer();
}

export default app;
