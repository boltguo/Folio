<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import UApp from "@nuxt/ui/components/App.vue";
import UButton from "@nuxt/ui/components/Button.vue";
import UInput from "@nuxt/ui/components/Input.vue";
import UTextarea from "@nuxt/ui/components/Textarea.vue";
import USelect from "@nuxt/ui/components/Select.vue";
import UDashboardGroup from "@nuxt/ui/components/DashboardGroup.vue";
import UDashboardNavbar from "@nuxt/ui/components/DashboardNavbar.vue";
import UDashboardSidebarCollapse from "@nuxt/ui/components/DashboardSidebarCollapse.vue";
import { zh_cn, en } from "@nuxt/ui/locale";
import WorkspaceSidebar from "./components/WorkspaceSidebar.vue";
import MailList from "./components/MailList.vue";
import MailReader from "./components/MailReader.vue";
import FormModal from "./components/FormModal.vue";
import DomainSetup from "./components/DomainSetup.vue";
import DomainCard from "./components/DomainCard.vue";
import SettingsPanel from "./components/SettingsPanel.vue";
import LanguageSelect from "./components/LanguageSelect.vue";
import {
  Inbox,
  Send,
  Star,
  Archive,
  Trash2,
  AtSign,
  PenSquare,
  Paperclip,
  Forward,
  LockKeyhole,
  X,
  AlertCircle,
  Minus,
  Maximize2,
  Minimize2,
} from "lucide-vue-next";
import { useMailStore, type BatchMailAction } from "./stores/mail";
import {
  api,
  ApiError,
  canEditSend,
  errorMessage,
  post,
  patch,
  del,
} from "./lib/api";
import {
  buildQuote,
  replyAllRecipients,
  replyRecipients,
  replyThreadHeaders,
  type ComposeMode,
} from "./lib/compose";
import { composeBodies, quoteText } from "../shared/quote";
import { AttachmentError, createAttachmentQueue } from "./lib/attachments";
import {
  inspectMailHtml,
  loadInlineImages,
  mailDocument,
} from "./lib/mail-document";
import {
  createDraftPersistence,
  DraftNotSavedError,
  emptyDraft,
  sendPersistedDraft,
  type DraftSnapshot,
} from "./lib/drafts";
import {
  composeSender,
  hasComposeContent,
  mailboxesForDomain,
} from "./lib/workspace";
import type {
  Domain,
  Mailbox,
  MailMessage,
  OAuthGrant,
  ResendCheckResult,
} from "../shared/types";

const store = useMailStore();
const { t, te, locale } = useI18n();
const authenticated = ref(false),
  checking = ref(true),
  loginEmail = ref(""),
  loginPassword = ref(""),
  loginError = ref(""),
  loggingIn = ref(false);
const domains = ref<Domain[]>([]),
  mailboxes = ref<Mailbox[]>([]),
  page = ref("inbox");
const smallScreen = ref(window.matchMedia("(max-width: 1023px)").matches);
const mobileNav = ref(false),
  compactNav = ref(false),
  filtersOpen = ref(false),
  composeMinimized = ref(false),
  composeExpanded = ref(false),
  refreshing = ref(false);
const composeOpen = ref(false),
  domainModal = ref(false),
  mailboxModal = ref(false),
  settingsOpen = ref(false),
  toast = ref("");
const domainName = ref(""),
  newMailbox = ref({ domainId: "", localPart: "", displayName: "" });
const setupDomainId = ref("");
const returnToSetup = ref("");
const setupDomain = computed(() =>
  domains.value.find((d) => d.id === setupDomainId.value),
);
const domainUpdating = ref(false);
const checkingResend = ref(false);
const resendCheck = ref<ResendCheckResult | null>(null);
const emptyCompose = emptyDraft;
const compose = ref(emptyCompose()),
  showCc = ref(false),
  showBcc = ref(false),
  sending = ref(false),
  sendLocked = ref(false),
  retrying = ref(false);
const composeMode = ref<ComposeMode>("new");
const quoteExpanded = ref(false);
const quotePreview = computed(() =>
  compose.value.quote ? quoteText(compose.value.quote) : "",
);
const attachmentQueue = createAttachmentQueue(() => compose.value);
const attachmentsLoading = attachmentQueue.loading;
const draftPersistence = createDraftPersistence();
const draftState = draftPersistence.state;
const draftReady = draftPersistence.ready;
const draftDirty = ref(false),
  draftHasRecord = ref(false),
  draftBusy = ref(false);
let draftSuspended = false;
let draftEditSequence = 0;
let draftSaveTimer: ReturnType<typeof setTimeout> | undefined;
const draftStatus = computed(() =>
  t(
    draftState.value === "conflict"
      ? "compose.draftConflict"
      : draftState.value === "error"
        ? "compose.draftSaveError"
        : draftDirty.value || draftState.value === "saving"
          ? "compose.draftSaving"
          : draftHasRecord.value
            ? "compose.draftSaved"
            : "compose.draftLocal",
  ),
);
const navItems = [
  { id: "inbox", label: "nav.inbox", icon: Inbox },
  { id: "sent", label: "nav.sent", icon: Send },
  { id: "starred", label: "nav.starred", icon: Star },
  { id: "archive", label: "nav.archive", icon: Archive },
  { id: "trash", label: "nav.trash", icon: Trash2 },
];
const titles: Record<string, string> = {
  inbox: "nav.inbox",
  sent: "nav.sent",
  starred: "nav.starred",
  archive: "nav.archive",
  trash: "nav.trash",
  domains: "nav.domains",
  mailboxes: "nav.mailboxes",
  settings: "settings.title",
};
const currentTitle = computed(() => t(titles[page.value] || "nav.inbox"));
const isMailPage = computed(() =>
  navItems.some((item) => item.id === page.value),
);
const senders = computed(() =>
  mailboxes.value.filter((m) => m.enabled && m.domain_sending_enabled),
);
const filteredMailboxes = computed(() =>
  mailboxesForDomain(mailboxes.value, store.domainFilter),
);
const hasFilters = computed(
  () =>
    !!(
      store.query ||
      store.domainFilter ||
      store.mailboxFilter ||
      store.unreadOnly
    ),
);
const selectionIndex = computed(() =>
  store.messages.findIndex((m) => m.id === store.selected?.id),
);
const dialogActive = computed(
  () =>
    !!(
      confirmation.value ||
      domainModal.value ||
      mailboxModal.value ||
      settingsOpen.value ||
      forwardingMailbox.value ||
      setupDomainId.value
    ),
);
function clearFilters() {
  store.query = "";
  store.domainFilter = "";
  store.mailboxFilter = "";
  store.unreadOnly = false;
}
async function refresh() {
  if (refreshing.value) return;
  refreshing.value = true;
  await perform(loadAll);
  refreshing.value = false;
}
function openMailbox(mailbox: Mailbox) {
  clearFilters();
  navigate("inbox");
  store.domainFilter = mailbox.domain_id;
  store.mailboxFilter = mailbox.id;
}
function addMailbox(domainId = "", continueSetup = false) {
  returnToSetup.value = continueSetup ? domainId : "";
  newMailbox.value.domainId = domainId || domains.value[0]?.id || "";
  mailboxModal.value = true;
}
function moveSelection(direction: number) {
  const message = store.messages[selectionIndex.value + direction];
  if (message && !store.opening) void store.open(message.id);
}
const showRemoteImages = ref(false);
const inlineImages = ref<Record<string, string>>({});
let inlineImageController: AbortController | null = null;
const mailHtmlInfo = computed(() =>
  inspectMailHtml(store.selected?.body_html || ""),
);
const emailDocument = computed(() =>
  mailDocument(store.selected?.body_html || "", {
    allowRemoteImages: showRemoteImages.value,
    inlineImages: inlineImages.value,
    quoteToggleLabel: t("mail.toggleQuoted"),
  }),
);
const forwardingMailbox = ref<Mailbox | null>(null),
  forwardingTarget = ref(""),
  confirmation = ref("");
let resolveConfirmation: ((answer: boolean) => void) | undefined;
function confirmAction(message: string): Promise<boolean> {
  resolveConfirmation?.(false);
  confirmation.value = message;
  return new Promise((resolve) => {
    resolveConfirmation = resolve;
  });
}
function answerConfirmation(answer: boolean) {
  confirmation.value = "";
  resolveConfirmation?.(answer);
  resolveConfirmation = undefined;
}
let toastTimer: ReturnType<typeof setTimeout>,
  searchTimer: ReturnType<typeof setTimeout>,
  refreshTimer: ReturnType<typeof setInterval>;

function notify(message: string) {
  toast.value = message;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toast.value = ""), 6000);
}
function draftSnapshot(): DraftSnapshot {
  return {
    version: 1,
    draft: {
      ...compose.value,
      attachments: compose.value.attachments.map((file) => ({ ...file })),
    },
    mode: composeMode.value,
    showCc: showCc.value,
    showBcc: showBcc.value,
    locked: sendLocked.value,
  };
}
function hasCurrentDraft() {
  return (
    draftHasRecord.value || sendLocked.value || hasComposeContent(compose.value)
  );
}
async function saveDraftNow(snapshot = draftSnapshot()): Promise<boolean> {
  clearTimeout(draftSaveTimer);
  if (draftSuspended || !draftReady.value) return false;
  const sequence = draftEditSequence;
  try {
    const saved = await draftPersistence.save(snapshot);
    if (saved) {
      draftHasRecord.value = true;
      if (sequence === draftEditSequence) draftDirty.value = false;
    }
    return saved;
  } catch {
    // The persistent inline error remains visible until a successful retry.
    return false;
  }
}
let draftLoaded = false;
async function restoreDraft(force = false) {
  if (draftBusy.value) return;
  if (draftLoaded && !force) {
    if (hasCurrentDraft()) {
      composeOpen.value = true;
      composeMinimized.value = true;
    }
    return;
  }
  clearTimeout(draftSaveTimer);
  draftBusy.value = true;
  draftSuspended = true;
  try {
    const snapshot = await draftPersistence.restore();
    if (!authenticated.value) return;
    attachmentQueue.cancel();
    compose.value = snapshot?.draft || emptyCompose();
    composeMode.value = snapshot?.mode || "new";
    showCc.value = snapshot?.showCc || false;
    showBcc.value = snapshot?.showBcc || false;
    sendLocked.value = snapshot?.locked || false;
    draftHasRecord.value = !!snapshot;
    draftDirty.value = false;
    draftLoaded = true;
    composeOpen.value = !!snapshot;
    composeMinimized.value = !!snapshot;
    composeExpanded.value = false;
    if (snapshot) notify(t("compose.draftRestored"));
  } catch {
    notify(t("compose.draftSaveError"));
  } finally {
    draftSuspended = false;
    draftBusy.value = false;
  }
}
async function retryDraftSave() {
  if (sending.value || draftBusy.value) return;
  if (draftState.value === "conflict") {
    if (!(await confirmAction(t("compose.loadSavedConfirm")))) return;
    await restoreDraft(true);
  } else if (!draftReady.value) await restoreDraft(true);
  else if (!(await saveDraftNow())) notify(t("compose.draftSaveError"));
}
async function removeCurrentDraft(): Promise<boolean> {
  clearTimeout(draftSaveTimer);
  attachmentQueue.cancel();
  draftBusy.value = true;
  draftSuspended = true;
  try {
    await draftPersistence.remove();
    composeOpen.value = false;
    composeMinimized.value = false;
    composeExpanded.value = false;
    compose.value = emptyCompose();
    composeMode.value = "new";
    showCc.value = false;
    showBcc.value = false;
    sendLocked.value = false;
    draftHasRecord.value = false;
    draftDirty.value = false;
    return true;
  } catch {
    return false;
  } finally {
    draftSuspended = false;
    draftBusy.value = false;
  }
}
async function perform(action: () => Promise<unknown>, message?: string) {
  try {
    await action();
    if (message) notify(message);
  } catch (error) {
    notify(errorMessage(error));
  }
}
async function loadAll() {
  const [d, m] = await Promise.all([
    api<Domain[]>("/domains"),
    api<Mailbox[]>("/mailboxes"),
  ]);
  if (!authenticated.value) return;
  domains.value = d;
  mailboxes.value = m;
  await Promise.all([store.loadStats(), store.load()]);
}
async function init() {
  checking.value = true;
  try {
    await api("/auth/me");
    authenticated.value = true;
    await restoreDraft();
    await loadAll();
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 401)) {
      loginError.value = errorMessage(error);
      notify(errorMessage(error));
    }
  } finally {
    checking.value = false;
  }
}
async function login() {
  if (loggingIn.value) return;
  loggingIn.value = true;
  loginError.value = "";
  try {
    await post("/auth/login", {
      email: loginEmail.value,
      password: loginPassword.value,
    });
    loginPassword.value = "";
    authenticated.value = true;
    await restoreDraft();
    await loadAll();
  } catch (error) {
    loginError.value = errorMessage(error);
    if (authenticated.value) notify(loginError.value);
  } finally {
    loggingIn.value = false;
  }
}
function sessionExpired() {
  attachmentQueue.cancel();
  if (draftDirty.value && draftReady.value) void saveDraftNow();
  authenticated.value = false;
  mobileNav.value = false;
  store.reset();
  page.value = "inbox";
  domains.value = [];
  mailboxes.value = [];
  forwardingMailbox.value = null;
  domainModal.value = false;
  mailboxModal.value = false;
  settingsOpen.value = false;
  resendCheck.value = null;
  answerConfirmation(false);
}
async function logout() {
  if (hasCurrentDraft() && !(await confirmAction(t("auth.logoutConfirm"))))
    return;
  if (
    hasCurrentDraft() &&
    !(await saveDraftNow()) &&
    !(await confirmAction(t("auth.logoutUnsaved")))
  )
    return;
  await perform(async () => {
    await post("/auth/logout", {});
    composeOpen.value = false;
    sessionExpired();
  });
}
async function changePassword(event: Event) {
  const form = new FormData(event.target as HTMLFormElement);
  await perform(async () => {
    await post("/auth/change-password", {
      currentPassword: form.get("current"),
      newPassword: form.get("next"),
    });
    settingsOpen.value = false;
    sessionExpired();
  }, t("auth.passwordChanged"));
}
function navigate(id: string) {
  mobileNav.value = false;
  page.value = id;
  store.clearSelection();
  if (navItems.some((item) => item.id === id)) store.folder = id;
}
async function updateDomain(
  domain: Domain,
  field: "receiving_enabled" | "sending_enabled",
) {
  if (domainUpdating.value) return;
  domainUpdating.value = true;
  await perform(async () => {
    await patch(`/domains/${domain.id}`, { [field]: !domain[field] });
    await loadAll();
  }, t("domains.updated"));
  domainUpdating.value = false;
}
async function createDomain() {
  await perform(async () => {
    const name = domainName.value.trim().toLowerCase();
    await post("/domains", { name });
    domainName.value = "";
    domainModal.value = false;
    await loadAll();
    setupDomainId.value = domains.value.find((d) => d.name === name)?.id || "";
  }, t("domains.added"));
}
async function createMailbox() {
  await perform(async () => {
    await post("/mailboxes", newMailbox.value);
    mailboxModal.value = false;
    newMailbox.value = { domainId: "", localPart: "", displayName: "" };
    await loadAll();
    if (returnToSetup.value) {
      setupDomainId.value = returnToSetup.value;
      returnToSetup.value = "";
    }
  }, t("mailboxes.created"));
}
async function removeItem(kind: "domains" | "mailboxes", id: string) {
  const name =
    kind === "domains"
      ? domains.value.find((d) => d.id === id)?.name
      : mailboxes.value.find((m) => m.id === id)?.email;
  if (
    !(await confirmAction(
      t(kind === "domains" ? "ui.deleteDomain" : "ui.deleteMailbox", { name }),
    ))
  )
    return;
  await perform(async () => {
    await del(`/${kind}/${id}`);
    await loadAll();
  }, t("mailboxes.deleted"));
}
async function toggleMailbox(mailbox: Mailbox) {
  await perform(async () => {
    await patch(`/mailboxes/${mailbox.id}`, { enabled: !mailbox.enabled });
    await loadAll();
  }, t("mailboxes.updated"));
}
function toggleForward(mailbox: Mailbox) {
  forwardingMailbox.value = mailbox;
  forwardingTarget.value = mailbox.forward_to || "";
}
async function saveForward() {
  if (!forwardingMailbox.value) return;
  const mailbox = forwardingMailbox.value,
    target = forwardingTarget.value.trim();
  await perform(async () => {
    await patch(`/mailboxes/${mailbox.id}`, {
      forwardEnabled: !!target.trim(),
      forwardTo: target.trim() || null,
    });
    forwardingMailbox.value = null;
    await loadAll();
  }, t("mailboxes.forwardUpdated"));
}
function startCompose(mode: ComposeMode = "new") {
  if (!draftReady.value || draftBusy.value) {
    notify(t("compose.draftSaveError"));
    return;
  }
  mobileNav.value = false;
  composeMinimized.value = false;
  if (composeOpen.value || hasCurrentDraft()) {
    composeOpen.value = true;
    if (mode !== "new") notify(t("ui.existingDraft"));
    void nextTick(() =>
      document
        .getElementById(compose.value.mailboxId ? "to" : "sender")
        ?.focus(),
    );
    return;
  }
  compose.value = {
    ...emptyCompose(),
    mailboxId: composeSender(mailboxes.value, store.mailboxFilter),
  };
  composeMode.value = mode;
  sendLocked.value = false;
  showCc.value = false;
  showBcc.value = false;
  quoteExpanded.value = false;
  const selected = store.selected;
  const replying = mode === "reply" || mode === "replyAll";
  if ((replying || mode === "forward") && selected) {
    compose.value.mailboxId = composeSender(
      mailboxes.value,
      "",
      selected.mailbox_email || "__removed__",
    );
    compose.value.subject = (replying ? /^re:/i : /^fwd:/i).test(
      selected.subject,
    )
      ? selected.subject
      : `${replying ? "Re" : "Fwd"}: ${selected.subject}`;
    compose.value.quote = buildQuote(
      selected,
      replying ? "reply" : "forward",
      {
        wrote: (name, time) => t("compose.wrote", { name, time }),
        forwarded: t("compose.forwarded"),
        from: t("compose.from"),
        date: t("compose.date"),
        to: t("compose.to"),
        cc: t("compose.cc"),
        subject: t("compose.subject"),
      },
      new Intl.DateTimeFormat(locale.value, {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(new Date(selected.received_at * 1000)),
    );
    quoteExpanded.value = mode === "forward";
    if (replying) {
      const recipients =
        mode === "replyAll"
          ? replyAllRecipients(
              selected,
              mailboxes.value.map((mailbox) => mailbox.email),
            )
          : { to: replyRecipients(selected), cc: [] };
      compose.value.to = recipients.to.join(", ");
      compose.value.cc = recipients.cc.join(", ");
      showCc.value = recipients.cc.length > 0;
      const thread = replyThreadHeaders(selected);
      compose.value.inReplyTo = thread.inReplyTo;
      compose.value.references = thread.references;
    }
  }
  composeOpen.value = true;
  if (mode === "forward" && selected?.attachments.length) {
    void attachmentQueue.addRemote(selected.attachments).then((result) => {
      if (result.failed.length) {
        notify(
          t("compose.forwardAttachmentsFailed", {
            count: result.failed.length,
          }),
        );
      } else if (result.skippedLimit > 0) {
        notify(
          t("compose.forwardAttachmentsSkipped", {
            count: result.skippedLimit,
          }),
        );
      }
    });
  }
  void nextTick(() => {
    const targetId = !compose.value.mailboxId
      ? "sender"
      : replying
        ? "compose-body"
        : "to";
    const element = document.getElementById(targetId);
    if (element instanceof HTMLTextAreaElement) {
      element.focus();
      element.setSelectionRange(0, 0);
      element.scrollTop = 0;
    } else {
      element?.focus();
    }
  });
}
/** Inline the quote as editable `>` text, e.g. to trim it or reply inline. */
function editQuote() {
  const quote = compose.value.quote;
  if (!quote) return;
  const own = compose.value.text.replace(/\s+$/, "");
  compose.value.text = `${own ? `${own}\n\n` : "\n\n"}${quoteText(quote)}`;
  compose.value.quote = null;
}
async function closeCompose() {
  if (sending.value || draftBusy.value) return;
  if (attachmentsLoading.value) {
    notify(t("compose.waitForAttachments"));
    return;
  }
  draftBusy.value = true;
  try {
    if (hasCurrentDraft() && !(await saveDraftNow())) {
      notify(t("compose.draftSaveError"));
      return;
    }
    composeOpen.value = false;
    composeMinimized.value = false;
    composeExpanded.value = false;
  } finally {
    draftBusy.value = false;
  }
}
async function discardCompose() {
  if (sending.value || draftBusy.value) return;
  if (
    (hasCurrentDraft() || attachmentsLoading.value) &&
    !(await confirmAction(
      t(sendLocked.value ? "compose.uncertainDiscard" : "compose.discard"),
    ))
  )
    return;
  if (!(await removeCurrentDraft())) notify(t("compose.draftDeleteError"));
}
async function addFiles(event: Event) {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files || []);
  try {
    await attachmentQueue.add(files);
  } catch (error) {
    notify(
      error instanceof AttachmentError
        ? error.code === "limit"
          ? t("compose.attachmentLimit")
          : t("compose.fileError", { name: error.filename })
        : errorMessage(error),
    );
  } finally {
    input.value = "";
  }
}
async function send() {
  if (sending.value || draftBusy.value) return;
  if (attachmentsLoading.value) {
    notify(t("compose.waitForAttachments"));
    return;
  }
  if (!store.resendConfigured) {
    notify(t("ui.missingService"));
    return;
  }
  if (!senders.value.some((m) => m.id === compose.value.mailboxId)) {
    notify(t("ui.chooseIdentity"));
    document.getElementById("sender")?.focus();
    return;
  }
  if (
    !compose.value.mailboxId ||
    !compose.value.to.trim() ||
    (!compose.value.text.trim() && !compose.value.quote)
  ) {
    notify(t("compose.required"));
    document
      .getElementById(
        !compose.value.mailboxId
          ? "sender"
          : !compose.value.to.trim()
            ? "to"
            : "compose-body",
      )
      ?.focus();
    return;
  }
  if (
    !sendLocked.value &&
    !compose.value.subject.trim() &&
    !(await confirmAction(t("ui.emptySubject")))
  )
    return;
  const wasLocked = sendLocked.value;
  sending.value = true;
  sendLocked.value = true;
  let submissionConfirmed = false;
  const addresses = (text: string) =>
    text
      .split(/[;,\n]/)
      .map((x) => x.trim())
      .filter(Boolean);
  try {
    await sendPersistedDraft(draftSnapshot(), saveDraftNow, (draft) =>
      api("/send", {
        method: "POST",
        headers: { "Idempotency-Key": draft.idempotencyKey },
        body: JSON.stringify({
          mailboxId: draft.mailboxId,
          to: addresses(draft.to),
          cc: addresses(draft.cc),
          bcc: addresses(draft.bcc),
          subject: draft.subject,
          ...composeBodies(draft.text, draft.quote),
          attachments: draft.attachments,
          inReplyTo: draft.inReplyTo || undefined,
          references: draft.references || undefined,
        }),
      }),
    );
    submissionConfirmed = true;
    if (!(await removeCurrentDraft())) {
      notify(t("compose.submittedCleanupFailed"));
      await Promise.all([store.load(), store.loadStats()]);
      return;
    }
    notify(t("compose.submitted"));
    await Promise.all([store.load(), store.loadStats()]);
  } catch (error) {
    if (error instanceof DraftNotSavedError) {
      sendLocked.value = wasLocked;
      notify(t("compose.saveBeforeSend"));
      return;
    }
    if (!submissionConfirmed && canEditSend(error, wasLocked)) {
      sendLocked.value = false;
      compose.value.idempotencyKey = crypto.randomUUID();
    }
    notify(
      submissionConfirmed
        ? t("compose.submittedRefreshFailed")
        : errorMessage(error),
    );
  } finally {
    sending.value = false;
  }
}
async function retry(message: MailMessage) {
  if (retrying.value) return;
  retrying.value = true;
  try {
    await store.retry(message);
  } finally {
    retrying.value = false;
  }
}
async function handleFailure(id: string, action: "replay" | "dismiss") {
  await perform(
    async () => {
      await post(`/settings/failures/${id}/${action}`, {});
      await loadAll();
    },
    action === "replay" ? t("settings.replayed") : t("settings.dismissed"),
  );
}
async function checkResend() {
  if (checkingResend.value) return;
  checkingResend.value = true;
  try {
    resendCheck.value = await post<ResendCheckResult>(
      "/settings/check-resend",
      {},
    );
  } catch (error) {
    notify(errorMessage(error));
  } finally {
    checkingResend.value = false;
  }
}
async function copyMcpUrl(url: string) {
  try {
    await navigator.clipboard.writeText(url);
    notify(t("settings.mcpCopied"));
  } catch {
    notify(url);
  }
}
async function revokeOAuthGrant(grant: OAuthGrant) {
  if (
    !(await confirmAction(
      t("settings.mcpRevokeConfirm", { name: grant.client_name }),
    ))
  )
    return;
  await perform(async () => {
    await del(`/settings/oauth-grants/${grant.id}`);
    await store.loadStats();
  }, t("settings.mcpRevoked"));
}
async function deleteForeverSelected() {
  const message = store.selected;
  if (!message?.is_deleted) return;
  if (!(await confirmAction(t("mail.deleteForeverConfirm")))) return;
  if (await store.deleteForever(message)) notify(t("mail.deletedForever"));
}
async function emptyTrash() {
  if (store.folder !== "trash" || !store.total) return;
  if (!(await confirmAction(t("mail.emptyTrashConfirm")))) return;
  const deleted = await store.emptyTrash();
  if (deleted !== null) notify(t("mail.trashEmptied"));
}
async function handleBatch(ids: string[], action: BatchMailAction) {
  if (!ids.length) return;
  if (
    action === "deleteForever" &&
    !(await confirmAction(
      t("mail.batchDeleteForeverConfirm", { count: ids.length }),
    ))
  )
    return;
  const count = await store.batchUpdate(ids, action);
  if (count !== null) notify(t("mail.batchUpdated", { count }));
}
function changePage(direction: number) {
  store.offset = Math.max(0, store.offset + direction * store.limit);
  store.clearSelection();
  void store.load();
}
watch(
  () => [
    store.folder,
    store.mailboxFilter,
    store.domainFilter,
    store.unreadOnly,
  ],
  () => {
    if (authenticated.value) {
      store.clearSelection();
      void store.load(true);
    }
  },
);
watch(
  () => store.query,
  () => {
    clearTimeout(searchTimer);
    store.requestId++;
    searchTimer = setTimeout(() => {
      if (authenticated.value) {
        store.clearSelection();
        void store.load(true);
      }
    }, 300);
  },
);
watch(
  () => [
    compose.value.mailboxId,
    compose.value.to,
    compose.value.cc,
    compose.value.bcc,
    compose.value.subject,
    compose.value.text,
    compose.value.inReplyTo,
    compose.value.references,
    compose.value.attachments,
    compose.value.quote,
  ],
  () => {
    if (!draftSuspended && !sendLocked.value && !sending.value)
      compose.value.idempotencyKey = crypto.randomUUID();
  },
  { deep: true, flush: "sync" },
);
watch(
  () => [
    compose.value,
    composeMode.value,
    showCc.value,
    showBcc.value,
    sendLocked.value,
  ],
  () => {
    if (draftSuspended || !draftReady.value || !hasCurrentDraft()) return;
    draftEditSequence++;
    draftDirty.value = true;
    clearTimeout(draftSaveTimer);
    if (draftState.value !== "conflict")
      draftSaveTimer = setTimeout(() => {
        void saveDraftNow();
      }, 400);
  },
  { deep: true, flush: "sync" },
);
watch(
  () => [store.selected?.id, store.selected?.body_html] as const,
  ([selectedId, bodyHtml]) => {
    inlineImageController?.abort();
    inlineImageController = null;
    showRemoteImages.value = false;
    inlineImages.value = {};
    const selected = store.selected;
    if (!selectedId || !bodyHtml || !selected?.attachments.length) return;
    const { contentIds } = mailHtmlInfo.value;
    if (!contentIds.length) return;
    const controller = new AbortController();
    inlineImageController = controller;
    void loadInlineImages(
      selected.attachments,
      contentIds,
      controller.signal,
    ).then((loaded) => {
      if (
        !controller.signal.aborted &&
        store.selected?.id === selectedId &&
        Object.keys(loaded).length
      )
        inlineImages.value = loaded;
    });
  },
);
watch(
  () => store.domainFilter,
  () => {
    if (!filteredMailboxes.value.some((m) => m.id === store.mailboxFilter))
      store.mailboxFilter = "";
  },
);
function resize() {
  smallScreen.value = window.matchMedia("(max-width: 1023px)").matches;
  if (!smallScreen.value) mobileNav.value = false;
}
function beforeUnload(event: BeforeUnloadEvent) {
  if (attachmentsLoading.value || draftDirty.value) {
    if (draftDirty.value && draftReady.value) void saveDraftNow();
    event.preventDefault();
    event.returnValue = "";
  }
}
function flushHiddenDraft() {
  if (
    document.visibilityState === "hidden" &&
    draftDirty.value &&
    draftReady.value
  )
    void saveDraftNow();
}
function keydown(event: KeyboardEvent) {
  if (event.isComposing || event.defaultPrevented) return;
  if (dialogActive.value || mobileNav.value) return;
  if (!authenticated.value) return;
  if ((event.target as HTMLElement).closest('[role="listbox"]')) return;
  if (
    smallScreen.value &&
    composeOpen.value &&
    !composeMinimized.value &&
    event.key === "Tab"
  ) {
    const items = Array.from(
      document.querySelectorAll<HTMLElement>(
        '.compose-window button:not([disabled]), .compose-window input:not([disabled]):not([type="hidden"]), .compose-window textarea:not([disabled]), .compose-window [tabindex="0"]',
      ),
    ).filter(
      (element) =>
        element.getClientRects().length &&
        element.getAttribute("type") !== "file",
    );
    if (event.shiftKey && document.activeElement === items[0]) {
      event.preventDefault();
      items.at(-1)?.focus();
    } else if (!event.shiftKey && document.activeElement === items.at(-1)) {
      event.preventDefault();
      items[0]?.focus();
    }
  }
  if (event.key === "Escape") {
    if (mobileNav.value) mobileNav.value = false;
    else if (composeOpen.value && !composeMinimized.value) {
      composeMinimized.value = true;
      void nextTick(() =>
        document.querySelector<HTMLElement>(".compose-heading")?.focus(),
      );
    } else store.clearSelection();
    return;
  }
  if (
    event.key === "Enter" &&
    (event.metaKey || event.ctrlKey) &&
    composeOpen.value &&
    !composeMinimized.value &&
    (event.target as HTMLElement).closest(".compose-window")
  ) {
    event.preventDefault();
    void send();
    return;
  }
  const target = event.target as HTMLElement;
  if (
    target.closest(
      "input, textarea, select, [role=combobox], [role=listbox], [contenteditable='true']",
    ) ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey
  )
    return;
  if (event.key === "/" && isMailPage.value) {
    event.preventDefault();
    document.getElementById("mail-search")?.focus();
  }
  if (event.key.toLowerCase() === "c") {
    event.preventDefault();
    startCompose();
  }
}
onMounted(() => {
  window.addEventListener("resize", resize);
  window.addEventListener("keydown", keydown);
  window.addEventListener("beforeunload", beforeUnload);
  document.addEventListener("visibilitychange", flushHiddenDraft);

  window.addEventListener("session-expired", sessionExpired);
  void init();
  refreshTimer = setInterval(() => {
    if (
      authenticated.value &&
      !store.loading &&
      document.visibilityState === "visible"
    ) {
      void perform(async () => {
        await Promise.all([store.load(), store.loadStats()]);
      });
    }
  }, 30_000);
});
onUnmounted(() => {
  inlineImageController?.abort();
  attachmentQueue.cancel();
  clearTimeout(draftSaveTimer);
  window.removeEventListener("resize", resize);
  window.removeEventListener("keydown", keydown);
  window.removeEventListener("beforeunload", beforeUnload);
  document.removeEventListener("visibilitychange", flushHiddenDraft);
  answerConfirmation(false);
  clearTimeout(searchTimer);
  clearTimeout(toastTimer);
  clearInterval(refreshTimer);
  window.removeEventListener("session-expired", sessionExpired);
});
</script>

<template>
  <UApp
    :locale="locale === 'zh-CN' ? zh_cn : en"
    :tooltip="{ delayDuration: 300 }"
  >
    <div v-if="checking" class="boot">
      <img
        class="brand-mark"
        src="/folio.svg"
        alt=""
        width="35"
        height="35"
        draggable="false"
      />
      {{ t("app.starting") }}
    </div>
    <div v-else-if="!authenticated" class="login-page">
      <aside class="login-story">
        <div class="login-story-brand">
          <img src="/folio.svg" alt="" width="40" height="40" /><b>Folio</b>
        </div>
        <div class="login-story-copy">
          <span class="eyebrow">{{ t("ui.privateWorkspace") }}</span>
          <h2>{{ t("ui.loginHeadline") }}</h2>
          <p>{{ t("ui.loginStory") }}</p>
        </div>
        <div class="login-story-foot">
          <LockKeyhole :size="17" /><span>{{ t("mail.ownership") }}</span
          ><span>01 — FOLIO</span>
        </div>
      </aside>
      <div class="login-card">
        <div class="brand-lockup">
          <img
            class="brand-mark"
            src="/folio.svg"
            alt=""
            width="35"
            height="35"
            draggable="false"
          />
          <div>
            <b>Folio</b><small>{{ t("app.tagline") }}</small>
          </div>
        </div>
        <LanguageSelect />
        <h1>{{ t("auth.title") }}</h1>
        <p>{{ t("auth.description") }}</p>
        <form @submit.prevent="login">
          <label for="login-email">{{ t("auth.email") }}</label><UInput
            class="w-full"
            id="login-email"
            v-model="loginEmail"
            type="email"
            autocomplete="username"
            required
          />
          <label for="login-password">{{ t("auth.password") }}</label><UInput
            class="w-full"
            id="login-password"
            v-model="loginPassword"
            type="password"
            autocomplete="current-password"
            required
          />
          <div v-if="loginError" class="form-error" role="alert">
            {{ loginError }}
          </div>
          <UButton
            color="primary"
            variant="solid"
            class="primary full"
            type="submit"
            :disabled="loggingIn"
          >
            {{ loggingIn ? t("auth.loggingIn") : t("auth.login") }}
          </UButton>
        </form>
        <div class="login-foot">
          <LockKeyhole :size="13" /> {{ t("auth.private") }}
        </div>
      </div>
    </div>

    <UDashboardGroup
      v-else
      unit="px"
      storage="local"
      storage-key="folio-layout-v2"
      :class="{ 'has-draft': composeOpen && composeMinimized }"
      :inert="(smallScreen && composeOpen && !composeMinimized) || undefined"
    >
      <WorkspaceSidebar
        v-model:open="mobileNav"
        v-model:collapsed="compactNav"
        :page="page"
        :unread="store.stats.unread"
        :mailboxes="mailboxes"
        :mailbox-filter="store.mailboxFilter"
        @navigate="
          (id) => {
            if (id === 'inbox') clearFilters();
            navigate(id);
          }
        "
        @compose="startCompose()"
        @mailbox="openMailbox"
      />
      <main
        class="flex-1 min-w-0 flex flex-col overflow-hidden"
        :aria-label="currentTitle"
      >
        <div
          v-if="store.undoAction"
          role="status"
          class="flex items-center gap-3 px-4 py-2 border-b border-default bg-elevated text-sm"
        >
          <span class="flex-1">{{
            t(`ui.actions.${store.undoAction.label}`)
          }}</span>
          <UButton
            variant="link"
            :loading="store.updating"
            @click="store.undo()"
            >{{ t("ui.undo") }}</UButton
          >
          <UButton
            color="neutral"
            variant="ghost"
            icon="i-lucide-x"
            :aria-label="t('common.close')"
            @click="store.undoAction = null"
          />
        </div>
        <div v-if="store.error" class="error-banner" role="alert">
          {{ store.error
          }}<UButton
            color="error"
            variant="ghost"
            size="xs"
            @click="store.error = ''"
            >{{ t("common.close") }}</UButton
          >
        </div>
        <div
          v-if="
            (!composeOpen && draftHasRecord) ||
            !draftReady ||
            ((draftState === 'error' || draftState === 'conflict') &&
              (composeMinimized || !composeOpen))
          "
          class="flex flex-wrap items-center gap-2 px-4 py-2 border-b border-default bg-elevated text-sm"
          role="status"
        >
          <span class="flex-1 min-w-0 break-words">{{
            draftState === "error" || draftState === "conflict" || !draftReady
              ? draftStatus
              : t("compose.savedDraftAvailable", {
                  subject: compose.subject || t("compose.title"),
                })
          }}</span>
          <UButton
            v-if="draftReady && draftHasRecord"
            variant="link"
            size="sm"
            @click="startCompose()"
          >
            {{ t("compose.continueDraft") }}
          </UButton>
          <UButton
            v-if="
              draftState === 'error' || draftState === 'conflict' || !draftReady
            "
            variant="link"
            size="sm"
            :loading="draftBusy"
            @click="retryDraftSave"
          >
            {{
              t(
                draftState === "conflict"
                  ? "compose.loadSaved"
                  : "compose.retrySave",
              )
            }}
          </UButton>
        </div>
        <div
          v-if="isMailPage"
          class="mail-workspace flex flex-1 min-h-0"
          :class="{ 'has-selection': store.selected || store.opening }"
        >
          <MailList
            v-model:filters-open="filtersOpen"
            :title="currentTitle"
            :domains="domains"
            :mailboxes="filteredMailboxes"
            :has-filters="hasFilters"
            :refreshing="refreshing"
            @clear="clearFilters"
            @refresh="refresh"
            @paginate="changePage"
            @setup="navigate(domains.length ? 'mailboxes' : 'domains')"
            @compose="startCompose()"
            @empty-trash="emptyTrash"
            @batch="handleBatch"
          />
          <MailReader
            :email-document="emailDocument"
            :retrying="retrying"
            :has-remote-images="mailHtmlInfo.hasRemoteImages"
            :remote-images-loaded="showRemoteImages"
            @compose="startCompose"
            @retry="store.selected && retry(store.selected)"
            @move="moveSelection"
            @load-remote-images="showRemoteImages = true"
            @delete-forever="deleteForeverSelected"
          />
        </div>
        <template v-else>
          <UDashboardNavbar :title="currentTitle">
            <template #leading><UDashboardSidebarCollapse /></template>
            <template #right>
              <UButton
                v-if="page === 'domains'"
                icon="i-lucide-plus"
                @click="domainModal = true"
                >{{ t("domains.add") }}</UButton
              >
              <UButton
                v-else-if="page === 'mailboxes'"
                icon="i-lucide-plus"
                @click="domains.length ? addMailbox() : (domainModal = true)"
                >{{
                  t(domains.length ? "mailboxes.create" : "domains.add")
                }}</UButton
              >
              <UButton
                icon="i-lucide-refresh-cw"
                color="neutral"
                variant="ghost"
                :aria-label="t('common.refresh')"
                :loading="refreshing"
                @click="refresh"
              />
            </template>
          </UDashboardNavbar>
          <section v-if="page === 'domains'" class="management-page">
            <div
              v-if="!domains.length"
              class="mb-6 rounded-lg border border-default bg-elevated/40 px-4 py-3 text-sm text-muted leading-relaxed"
            >
              {{ t("ui.setupOverview") }}
            </div>
            <div class="domain-grid">
              <DomainCard
                v-for="d in domains"
                :key="d.id"
                :domain="d"
                @configure="setupDomainId = d.id"
                @mailbox="addMailbox(d.id)"
                @remove="removeItem('domains', d.id)"
              />
            </div>
          </section>
          <section v-else-if="page === 'mailboxes'" class="management-page">
            <div class="table-card">
              <table v-if="mailboxes.length">
                <thead>
                  <tr>
                    <th>{{ t("nav.mailboxes") }}</th>
                    <th>{{ t("mailboxes.forwarding") }}</th>
                    <th>{{ t("common.status") }}</th>
                    <th>{{ t("common.actions") }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="m in mailboxes" :key="m.id">
                    <td>
                      <UButton
                        color="neutral"
                        variant="ghost"
                        type="button"
                        class="mailbox-cell"
                        @click="openMailbox(m)"
                        :title="t('ui.openMailbox')"
                      >
                        <AtSign :size="15" />
                        <div>
                          <b>{{ m.email }}</b><small v-if="m.display_name">{{
                            m.display_name
                          }}</small>
                        </div>
                      </UButton>
                    </td>

                    <td :data-label="t('mailboxes.forwarding')">
                      <UButton
                        color="neutral"
                        variant="link"
                        class="max-w-56"
                        :ui="{ label: 'truncate' }"
                        :label="
                          m.forward_enabled && m.forward_to
                            ? m.forward_to
                            : t('ui.configureForward')
                        "
                        :aria-label="
                          t('ui.configureForwardFor', { email: m.email })
                        "
                        :title="
                          m.forward_enabled && m.forward_to
                            ? m.forward_to
                            : undefined
                        "
                        @click="toggleForward(m)"
                      />
                    </td>

                    <td :data-label="t('common.status')">
                      <span
                        class="status"
                        :class="m.enabled ? 'active' : 'pending'"
                        >{{
                          m.enabled ? t("common.enabled") : t("common.disabled")
                        }}</span
                      >
                    </td>
                    <td>
                      <UButton
                        color="neutral"
                        variant="ghost"
                        type="button"
                        class="text-btn"
                        @click="toggleMailbox(m)"
                      >
                        {{
                          m.enabled ? t("common.disable") : t("common.enable")
                        }}</UButton><UButton
                        color="neutral"
                        variant="ghost"
                        type="button"
                        class="text-btn"
                        @click="removeItem('mailboxes', m.id)"
                      >
                        {{ t("common.delete") }}
                      </UButton>
                    </td>
                  </tr>
                </tbody>
              </table>
              <div v-if="!mailboxes.length" class="table-empty">
                <AtSign :size="28" /><b>{{
                  t(domains.length ? "mailboxes.empty" : "ui.addDomainFirst")
                }}</b>
              </div>
            </div>
          </section>
          <section v-else class="management-page">
            <SettingsPanel
              :checking-resend="checkingResend"
              :resend-check="resendCheck"
              @password="settingsOpen = true"
              @logout="logout"
              @failure="handleFailure"
              @check-resend="checkResend"
              @copy-mcp="copyMcpUrl"
              @revoke-grant="revokeOAuthGrant"
            />
          </section>
        </template>
      </main>
    </UDashboardGroup>
    <div
      v-if="authenticated && composeOpen"
      class="compose-dock"
      :class="{ minimized: composeMinimized, expanded: composeExpanded }"
      :inert="dialogActive || (smallScreen && mobileNav) || undefined"
    >
      <div
        class="compose-window"
        role="dialog"
        :aria-modal="(smallScreen && !composeMinimized) || undefined"
        :aria-label="t('compose.title')"
      >
        <div class="compose-head">
          <UButton
            color="neutral"
            variant="ghost"
            type="button"
            v-if="composeMinimized"
            class="compose-heading"
            :aria-label="t('ui.restoreComposer')"
            @click="startCompose()"
          >
            <PenSquare :size="17" /><b>{{
              compose.subject || t("compose.title")
            }}</b>
          </UButton>
          <div v-else class="compose-heading">
            <PenSquare :size="17" /><b>{{
              compose.subject || t("compose.title")
            }}</b>
          </div>
          <div class="compose-controls">
            <UButton
              color="neutral"
              variant="ghost"
              square
              size="sm"
              type="button"
              v-if="!composeMinimized"
              class="icon-btn"
              :aria-label="
                t(
                  composeMinimized
                    ? 'ui.restoreComposer'
                    : 'ui.minimizeComposer',
                )
              "
              @click="composeMinimized = !composeMinimized"
            >
              <component
                :is="composeMinimized ? Maximize2 : Minus"
                :size="17" /></UButton
            ><UButton
              color="neutral"
              variant="ghost"
              square
              size="sm"
              type="button"
              class="icon-btn"
              :aria-label="t('compose.discardAction')"
              :title="t('compose.discardAction')"
              :disabled="sending || draftBusy"
              @click="discardCompose"
            >
              <Trash2 :size="16" /> </UButton
            ><UButton
              color="neutral"
              variant="ghost"
              square
              size="sm"
              type="button"
              v-if="!composeMinimized"
              class="icon-btn expand-composer"
              :aria-label="
                t(composeExpanded ? 'ui.shrinkComposer' : 'ui.expandComposer')
              "
              @click="
                composeExpanded = !composeExpanded;
                composeMinimized = false;
              "
            >
              <component
                :is="composeExpanded ? Minimize2 : Maximize2"
                :size="16" /></UButton
            ><UButton
              color="neutral"
              variant="ghost"
              square
              size="sm"
              type="button"
              class="icon-btn"
              :aria-label="t('compose.close')"
              :disabled="sending || draftBusy"
              @click="closeCompose"
            >
              <X :size="18" />
            </UButton>
          </div>
        </div>
        <div
          v-if="!compose.mailboxId || !store.resendConfigured"
          class="composer-notice"
        >
          <AlertCircle :size="17" /><span>{{
            !senders.length
              ? t("ui.noSender")
              : !compose.mailboxId
                ? t("ui.chooseIdentity")
                : t("ui.missingService")
          }}</span
          ><UButton
            color="neutral"
            variant="ghost"
            type="button"
            class="text-btn"
            @click="
              composeMinimized = true;
              navigate(
                !compose.mailboxId || !senders.length ? 'domains' : 'settings',
              );
            "
          >
            {{ t("ui.configure") }}
          </UButton>
        </div>
        <fieldset
          :disabled="sending || sendLocked || draftBusy"
          class="compose-fields"
        >
          <div class="compose-field">
            <label for="sender">{{ t("compose.from") }}</label><USelect
              id="sender"
              v-model="compose.mailboxId"
              :items="
                senders.map((m) => ({
                  value: m.id,
                  label: m.display_name
                    ? m.display_name + ' (' + m.email + ')'
                    : m.email,
                }))
              "
              :placeholder="t('compose.chooseSender')"
              :disabled="sending || sendLocked || draftBusy"
              class="w-full"
            />
          </div>
          <div class="compose-field">
            <label for="to">{{ t("compose.to") }}</label><UInput
              class="w-full"
              id="to"
              v-model="compose.to"
              placeholder="recipient@example.com"
            />
            <div class="cc-links">
              <UButton
                color="neutral"
                variant="ghost"
                type="button"
                :aria-expanded="showCc"
                @click="showCc = !showCc"
              >
                {{ t("compose.cc")
                }}{{ !showCc && compose.cc.trim() ? " •" : "" }}</UButton
              ><UButton
                color="neutral"
                variant="ghost"
                type="button"
                :aria-expanded="showBcc"
                @click="showBcc = !showBcc"
              >
                {{ t("compose.bcc")
                }}{{ !showBcc && compose.bcc.trim() ? " •" : "" }}
              </UButton>
            </div>
          </div>
          <div v-if="showCc" class="compose-field">
            <label for="cc">{{ t("compose.cc") }}</label><UInput
              class="w-full"
              id="cc"
              v-model="compose.cc"
            />
          </div>
          <div v-if="showBcc" class="compose-field">
            <label for="bcc">{{ t("compose.bcc") }}</label><UInput
              class="w-full"
              id="bcc"
              v-model="compose.bcc"
            />
          </div>
          <div class="compose-field">
            <label for="subject">{{ t("compose.subject") }}</label><UInput
              class="w-full"
              id="subject"
              v-model="compose.subject"
              maxlength="998"
              :placeholder="t('compose.subjectPlaceholder')"
            />
          </div>
          <UTextarea
            :rows="9"
            variant="none"
            :ui="{
              root: 'items-stretch',
              base: 'resize-none rounded-none ring-0 focus-visible:ring-0 focus-visible:outline-none p-5',
            }"
            id="compose-body"
            v-model="compose.text"
            class="compose-body"
            :aria-label="t('mail.body')"
            :placeholder="t('compose.bodyPlaceholder')"
          ></UTextarea>
          <div v-if="compose.quote" class="compose-quote">
            <div class="compose-quote-actions">
              <button
                type="button"
                class="quote-toggle"
                :aria-expanded="quoteExpanded"
                :title="
                  t(quoteExpanded ? 'compose.hideQuote' : 'compose.showQuote')
                "
                :aria-label="
                  t(quoteExpanded ? 'compose.hideQuote' : 'compose.showQuote')
                "
                @click="quoteExpanded = !quoteExpanded"
              >
                •••
              </button>
              <UButton
                color="neutral"
                variant="link"
                size="xs"
                type="button"
                :disabled="sending || sendLocked"
                @click="editQuote"
              >
                {{ t("compose.editQuote") }}
              </UButton>
              <UButton
                color="neutral"
                variant="link"
                size="xs"
                type="button"
                :disabled="sending || sendLocked"
                @click="compose.quote = null"
              >
                {{ t("compose.removeQuote") }}
              </UButton>
            </div>
            <pre v-if="quoteExpanded" class="compose-quote-preview">{{
              quotePreview
            }}</pre>
          </div>
          <div class="compose-attachments">
            <p
              v-if="
                composeMode === 'forward' &&
                (compose.attachments.length || attachmentsLoading)
              "
              class="text-xs text-muted mb-3"
            >
              {{ t("ui.forwardBodyHint") }}
            </p>
            <label
              class="attach-label"
              tabindex="0"
              @keydown.enter.prevent="
                ($event.currentTarget as HTMLElement)
                  .querySelector('input')
                  ?.click()
              "
              @keydown.space.prevent="
                ($event.currentTarget as HTMLElement)
                  .querySelector('input')
                  ?.click()
              "
              ><Paperclip :size="17" />{{ t("compose.addAttachments")
              }}<input
                type="file"
                multiple
                hidden
                :disabled="attachmentsLoading || sending || sendLocked"
                @change="addFiles"
            /></label>
            <p
              v-if="attachmentsLoading"
              class="text-xs text-muted"
              role="status"
            >
              {{ t("compose.readingAttachments") }}
            </p>
            <div v-for="(a, index) in compose.attachments" :key="index">
              {{ a.filename
              }}<UButton
                color="neutral"
                variant="ghost"
                type="button"
                class="text-btn"
                @click="compose.attachments.splice(index, 1)"
              >
                {{ t("common.remove") }}
              </UButton>
            </div>
          </div>
        </fieldset>
        <div v-if="sendLocked && !sending" class="error-banner">
          {{ t("compose.locked") }}
        </div>
        <div
          v-if="draftState === 'error' || draftState === 'conflict'"
          class="error-banner"
          role="alert"
        >
          <span>{{ draftStatus }}</span>
          <UButton
            variant="link"
            color="error"
            size="xs"
            @click="retryDraftSave"
          >
            {{
              t(
                draftState === "conflict"
                  ? "compose.loadSaved"
                  : "compose.retrySave",
              )
            }}
          </UButton>
        </div>
        <div class="compose-foot">
          <span :title="t('compose.draftPrivacy')" role="status"
            >{{
              draftState === "error" || draftState === "conflict"
                ? t("compose.draftNotSaved")
                : draftStatus
            }}<small>⌘ / Ctrl + Enter</small></span
          ><UButton
            color="primary"
            variant="solid"
            type="button"
            class="primary"
            :disabled="
              sending ||
              draftBusy ||
              !draftReady ||
              attachmentsLoading ||
              !compose.mailboxId ||
              !store.resendConfigured
            "
            @click="send"
          >
            <Send :size="15" />{{
              sending
                ? t("compose.sending")
                : sendLocked
                  ? t("compose.retry")
                  : t("compose.send")
            }}
          </UButton>
        </div>
      </div>
    </div>
    <FormModal
      v-if="authenticated"
      :open="domainModal"
      :title="t('domains.add')"
      @update:open="domainModal = $event"
    >
      <form class="modal" @submit.prevent="createDomain">
        <label for="domain">{{ t("common.domain") }}</label><UInput
          class="w-full"
          id="domain"
          v-model="domainName"
          placeholder="example.com"
          required
        />
        <div class="modal-note">
          <AlertCircle :size="15" />{{ t("domains.setupHint") }}
        </div>
        <div class="modal-actions">
          <UButton
            color="primary"
            variant="solid"
            class="primary"
            type="submit"
            >{{ t("domains.add") }}</UButton
          >
        </div>
      </form>
    </FormModal>
    <FormModal
      v-if="authenticated"
      :open="mailboxModal"
      :title="t('mailboxes.createTitle')"
      @update:open="mailboxModal = $event"
    >
      <form class="modal" @submit.prevent="createMailbox">
        <label for="mailbox-domain">{{ t("mailboxes.domain") }}</label><USelect
          id="mailbox-domain"
          v-model="newMailbox.domainId"
          :items="domains.map((d) => ({ value: d.id, label: d.name }))"
          :placeholder="t('mailboxes.chooseDomain')"
          class="w-full"
          required
        /><label for="local-part">{{ t("mailboxes.localPart") }}</label
        ><UInput
          class="w-full"
          id="local-part"
          v-model="newMailbox.localPart"
          placeholder="hello"
          maxlength="64"
          required
        /><label for="display-name">{{ t("mailboxes.displayName") }}</label
        ><UInput
          class="w-full"
          id="display-name"
          v-model="newMailbox.displayName"
          maxlength="100"
        />
        <p
          v-if="newMailbox.localPart && newMailbox.domainId"
          class="mt-3 text-sm text-primary break-all"
        >
          {{ newMailbox.localPart.trim() }}@{{
            domains.find((d) => d.id === newMailbox.domainId)?.name
          }}
        </p>
        <div class="modal-actions">
          <UButton
            color="primary"
            variant="solid"
            class="primary"
            type="submit"
          >
            {{ t("mailboxes.create") }}
          </UButton>
        </div>
      </form>
    </FormModal>
    <DomainSetup
      v-if="authenticated"
      :domain="setupDomain"
      :busy="domainUpdating"
      @close="setupDomainId = ''"
      @toggle="(field) => setupDomain && updateDomain(setupDomain, field)"
      @mailbox="
        () => {
          const id = setupDomainId;
          setupDomainId = '';
          addMailbox(id, true);
        }
      "
    />
    <FormModal
      v-if="authenticated"
      :open="settingsOpen"
      :title="t('auth.changePassword')"
      @update:open="settingsOpen = $event"
    >
      <form class="modal" @submit.prevent="changePassword">
        <label for="current-password">{{
          t("auth.currentPassword")
        }}</label><UInput
          class="w-full"
          id="current-password"
          name="current"
          type="password"
          autocomplete="current-password"
          required
        /><label for="new-password">{{ t("auth.newPassword") }}</label
        ><UInput
          class="w-full"
          id="new-password"
          name="next"
          type="password"
          autocomplete="new-password"
          minlength="12"
          maxlength="256"
          required
        />
        <div class="modal-actions">
          <UButton
            color="primary"
            variant="solid"
            class="primary"
            type="submit"
          >
            {{ t("auth.savePassword") }}
          </UButton>
        </div>
      </form>
    </FormModal>
    <FormModal
      v-if="authenticated"
      :open="!!forwardingMailbox"
      :title="t('mailboxes.forwarding')"
      @update:open="!$event && (forwardingMailbox = null)"
    >
      <form class="modal" @submit.prevent="saveForward">
        <p>
          {{ t("mailboxes.forwardHint", { email: forwardingMailbox?.email }) }}
        </p>
        <label for="forward-to">{{ t("mailboxes.forwardTo") }}</label><UInput
          class="w-full"
          id="forward-to"
          v-model="forwardingTarget"
          type="email"
          placeholder="target@example.com"
        />
        <div class="modal-actions">
          <UButton
            color="neutral"
            variant="outline"
            class="secondary"
            type="button"
            @click="forwardingMailbox = null"
          >
            {{ t("common.cancel") }}</UButton><UButton
            color="primary"
            variant="solid"
            class="primary"
            type="submit"
          >
            {{ t("mailboxes.saveForward") }}
          </UButton>
        </div>
      </form>
    </FormModal>
    <FormModal
      :open="!!confirmation"
      :title="t('common.confirmTitle')"
      @update:open="!$event && answerConfirmation(false)"
    >
      <div class="modal">
        <p>{{ confirmation }}</p>
        <div class="modal-actions">
          <UButton
            color="neutral"
            variant="outline"
            type="button"
            class="secondary"
            @click="answerConfirmation(false)"
          >
            {{ t("common.cancel") }}</UButton><UButton
            color="primary"
            variant="solid"
            type="button"
            class="primary"
            @click="answerConfirmation(true)"
          >
            {{ t("common.confirm") }}
          </UButton>
        </div>
      </div>
    </FormModal>
    <Transition
      ><div v-if="toast" class="toast" role="status">
        {{ toast }}
      </div></Transition
    >
  </UApp>
</template>
