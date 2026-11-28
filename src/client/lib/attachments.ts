import { computed, ref } from "vue";
import type { Attachment, ComposeAttachment } from "../../shared/types";

export const MAX_ATTACHMENT_COUNT = 10;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const validContentType = /^[\w.+-]+\/[\w.+-]+$/;

export class AttachmentError extends Error {
  constructor(
    public readonly code: "limit" | "read",
    public readonly filename = "",
  ) {
    super(code);
  }
}

export interface RemoteAttachmentResult {
  added: number;
  skippedLimit: number;
  failed: string[];
}

export function normalizeAttachmentType(value?: string | null): string {
  const base = (value || "").split(";")[0].trim().toLowerCase();
  return validContentType.test(base) ? base : "application/octet-stream";
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export async function fetchRemoteAttachment(
  attachment: Attachment,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<string> {
  const response = await fetcher(
    `/api/v1/messages/attachments/${attachment.id}`,
    { credentials: "same-origin", signal },
  );
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return bytesToBase64(new Uint8Array(await response.arrayBuffer()));
}

export function readAttachment(
  file: File,
  signal: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const abort = () => reader.abort();
    const finish = (action: () => void) => {
      signal.removeEventListener("abort", abort);
      action();
    };
    if (signal.aborted) {
      reject(new DOMException("Attachment reading cancelled", "AbortError"));
      return;
    }
    reader.onload = () =>
      finish(() => resolve(String(reader.result).split(",")[1] || ""));
    reader.onerror = () => finish(() => reject(reader.error));
    reader.onabort = () =>
      finish(() =>
        reject(new DOMException("Attachment reading cancelled", "AbortError")),
      );
    signal.addEventListener("abort", abort, { once: true });
    try {
      reader.readAsDataURL(file);
    } catch (error) {
      finish(() => reject(error));
    }
  });
}

const attachmentSize = (content: string) =>
  Math.floor((content.length * 3) / 4) -
  (content.endsWith("==") ? 2 : content.endsWith("=") ? 1 : 0);

const totalAttachmentBytes = (attachments: ComposeAttachment[]) =>
  attachments.reduce(
    (total, attachment) => total + attachmentSize(attachment.content),
    0,
  );

/** Queue reads within one draft; cancelled or replaced drafts never receive late files. */
export function createAttachmentQueue(
  getDraft: () => { attachments: ComposeAttachment[] },
  readFile = readAttachment,
) {
  const pending = ref(0);
  let generation = 0;
  let tail = Promise.resolve();
  let activeRead: AbortController | null = null;

  function cancel() {
    generation++;
    pending.value = 0;
    activeRead?.abort();
    activeRead = null;
    tail = Promise.resolve();
  }

  function add(files: File[]): Promise<void> {
    const draft = getDraft();
    const epoch = generation;
    let remaining = files.length;
    pending.value += remaining;
    const current = () => epoch === generation && draft === getDraft();
    const task = tail.then(async () => {
      try {
        for (const file of files) {
          if (!current()) return;
          const bytes = totalAttachmentBytes(draft.attachments);
          if (
            draft.attachments.length >= MAX_ATTACHMENT_COUNT ||
            bytes + file.size > MAX_ATTACHMENT_BYTES
          )
            throw new AttachmentError("limit");
          const controller = new AbortController();
          activeRead = controller;
          let content: string;
          try {
            content = await readFile(file, controller.signal);
          } catch {
            if (!current()) return;
            throw new AttachmentError("read", file.name);
          } finally {
            if (activeRead === controller) activeRead = null;
          }
          if (!current()) return;
          draft.attachments.push({
            filename: file.name,
            content,
            contentType: normalizeAttachmentType(file.type),
          });
          remaining--;
          pending.value--;
        }
      } finally {
        if (epoch === generation) pending.value -= remaining;
      }
    });
    tail = task.catch(() => {});
    return task;
  }

  function addRemote(
    attachments: Attachment[],
    fetchFile: (
      attachment: Attachment,
      signal: AbortSignal,
    ) => Promise<string> = fetchRemoteAttachment,
  ): Promise<RemoteAttachmentResult> {
    const draft = getDraft();
    const epoch = generation;
    let remaining = attachments.length;
    pending.value += remaining;
    const current = () => epoch === generation && draft === getDraft();
    const result: RemoteAttachmentResult = {
      added: 0,
      skippedLimit: 0,
      failed: [],
    };
    const task = tail.then(async () => {
      try {
        for (const attachment of attachments) {
          if (!current()) return result;
          const bytes = totalAttachmentBytes(draft.attachments);
          if (
            draft.attachments.length >= MAX_ATTACHMENT_COUNT ||
            bytes + attachment.size > MAX_ATTACHMENT_BYTES
          ) {
            result.skippedLimit++;
            remaining--;
            pending.value--;
            continue;
          }
          const controller = new AbortController();
          activeRead = controller;
          let content: string;
          try {
            content = await fetchFile(attachment, controller.signal);
          } catch {
            if (!current()) return result;
            result.failed.push(attachment.filename);
            remaining--;
            pending.value--;
            continue;
          } finally {
            if (activeRead === controller) activeRead = null;
          }
          if (!current()) return result;
          const decodedBytes = attachmentSize(content);
          if (
            draft.attachments.length >= MAX_ATTACHMENT_COUNT ||
            totalAttachmentBytes(draft.attachments) + decodedBytes >
              MAX_ATTACHMENT_BYTES
          ) {
            result.skippedLimit++;
          } else {
            draft.attachments.push({
              filename: attachment.filename.slice(0, 180) || "attachment",
              content,
              contentType: normalizeAttachmentType(attachment.content_type),
            });
            result.added++;
          }
          remaining--;
          pending.value--;
        }
        return result;
      } finally {
        if (epoch === generation) pending.value -= remaining;
      }
    });
    tail = task.then(
      () => {},
      () => {},
    );
    return task;
  }

  return {
    add,
    addRemote,
    cancel,
    pending,
    loading: computed(() => pending.value > 0),
  };
}
