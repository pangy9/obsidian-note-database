import { Modal, TFile, ViewStateResult, WorkspaceLeaf } from "obsidian";
import { DataSource } from "../data/DataSource";
import { StatusPresetDef } from "../data/types";
import { t } from "../i18n";
import { DatabaseView } from "./DatabaseView";
import { makeModalDraggable } from "./modals/ModalDrag";

export const DATABASE_FILE_VIEW_TYPE = "note-database-file-view";

export class DatabaseFileDashboardView extends DatabaseView {
  allowNoFile = false;
  file: TFile | null = null;
  navigation = true;
  private get filePath(): string { return this.boundDatabasePath ?? ""; }

  constructor(
    leaf: WorkspaceLeaf,
    dataSource: DataSource,
    filePath: string,
    databaseFolder: string,
    statusPresets: StatusPresetDef[],
    defaultStatusPresetId: string | undefined,
    onConfigChanged: () => Promise<void>,
    private readonly openMarkdown: (file: TFile) => Promise<void>,
  ) {
    super(leaf, dataSource, [], databaseFolder, statusPresets, defaultStatusPresetId, onConfigChanged, filePath);
    this.syncFileReference();
  }

  getViewType(): string {
    return DATABASE_FILE_VIEW_TYPE;
  }

  protected get hideDatabaseActions(): boolean {
    return true;
  }

  getDisplayText(): string {
    if (!this.filePath) return t("app.name");
    return this.getDisplayFileName(this.filePath);
  }

  getIcon(): string {
    return "database";
  }

  getState(): Record<string, unknown> {
    return {
      ...super.getState(),
      file: this.filePath,
    };
  }

  getEphemeralState(): Record<string, unknown> {
    return this.withFilePath(super.getEphemeralState());
  }

  setEphemeralState(state: unknown): void {
    super.setEphemeralState(state);
  }

  async setState(state: unknown, result: ViewStateResult): Promise<void> {
    const nextPath = this.getStateFilePath(state);
    if (nextPath && nextPath !== this.filePath) {
      this.boundDatabasePath = nextPath;
      this.syncFileReference();
      this.contentEl.empty();
    }
    await super.setState(state, result);
    if (!nextPath || nextPath !== this.filePath) return;
    this.syncFileReference();
    const file = this.file;
    if (file) await this.dataSource.verifyDatabaseFile(file);
    if (nextPath !== this.filePath || file !== this.file) return;
    this.openViewReference(nextPath);
    this.syncLeafFileState();
  }

  async onOpen(): Promise<void> {
    this.syncFileReference();
    if (this.file) await this.dataSource.verifyDatabaseFile(this.file);
    await super.onOpen();
    this.contentEl.addClass("note-database-file-view");
    this.syncLeafFileState();
  }

  async onRename(file: TFile): Promise<void> {
    if (this.file !== file) return;
    this.renameBoundDatabase(file.path);
    this.openViewReference(file.path);
    this.syncLeafFileState();
  }

  protected renderToolbar(): void {
    this.syncFileReference();
    super.renderToolbar();
  }

  protected renderEmptyDashboard(): void {
    if (!this.filePath) return;
    this.syncFileReference();
    const file = this.file;
    const state = file && this.dataSource.getDatabaseFileState(file);
    const panel = this.contentEl.createDiv({ cls: "db-empty db-empty-dashboard db-recovery" });
    if (state?.kind === "ordinary" && file) {
      // An automatic fallback also runs in background tabs. Only explicit editing uses source mode.
      if (this.leaf.view === this) {
        void this.leaf.setViewState({ type: "markdown", state: { file: file.path }, active: false });
      }
      return;
    }
    const checking = state?.kind === "checking";
    panel.createDiv({
      cls: "db-empty-title",
      text: t(checking ? "recovery.checking" : "recovery.title", { name: this.filePath }),
    });
    if (!checking) {
      const reason = state?.kind === "blocked" ? state.reason : "missing";
      const line = state?.kind === "blocked" && state.line ? t("recovery.line", { line: state.line }) : "";
      panel.createDiv({ text: t("recovery." + reason) + line });
      panel.createDiv({ text: t("recovery.paused") });
    }
    const retry = panel.createEl("button", { cls: "mod-cta", text: t("recovery.retry") });
    retry.disabled = checking || !file;
    retry.addEventListener("click", () => { void this.retryDefinition(); });
    if (file) {
      const source = panel.createEl("button", { text: t("recovery.source") });
      source.addEventListener("click", () => { void this.previewSource(file); });
    }
    const guide = panel.createEl("details");
    guide.createEl("summary", { text: t("recovery.guide") });
    guide.createEl("p", { text: t("recovery.steps") });
  }

  /** Closing a Markdown editor can normalize CRLF. Inspect the original bytes without creating an editor. */
  private async previewSource(file: TFile): Promise<void> {
    const path = file.path;
    const modal = new Modal(this.app);
    modal.titleEl.setText(path);
    makeModalDraggable(modal, modal.titleEl);
    modal.contentEl.createEl("p", { text: t("recovery.editWarning") });
    const edit = modal.contentEl.createEl("button", { text: t("recovery.edit") });
    edit.onclick = () => {
      modal.close();
      if (this.leaf.view === this && this.file === file && this.app.vault.getFileByPath(path) === file) {
        void this.openMarkdown(file);
      }
    };
    const content = modal.contentEl.createEl("pre");
    modal.open();
    try {
      const raw = await this.app.vault.adapter.read(path);
      if (this.app.vault.getFileByPath(path) !== file || this.leaf.view !== this) {
        modal.close();
        return;
      }
      content.setText(raw);
    } catch {
      content.setText(t("recovery.read"));
    }
  }

  private async retryDefinition(): Promise<void> {
    this.syncFileReference();
    const file = this.file;
    if (!file) return;
    await this.dataSource.verifyDatabaseFile(file, true);
    if (this.file === file && this.filePath === file.path) this.openViewReference(file.path);
  }

  private getStateFilePath(state: unknown): string {
    if (!state || typeof state !== "object" || Array.isArray(state)) return "";
    const file = (state as { file?: unknown }).file;
    return typeof file === "string" ? file : "";
  }

  private getDisplayFileName(path: string): string {
    const fileName = path.split("/").pop() || path;
    return fileName.replace(/\.md$/i, "");
  }

  private withFilePath(state: unknown): Record<string, unknown> {
    const base = state && typeof state === "object" && !Array.isArray(state)
      ? { ...(state as Record<string, unknown>) }
      : {};
    if (this.filePath) base.file = this.filePath;
    return base;
  }

  private syncFileReference(): void {
    this.file = this.filePath ? this.app.vault.getFileByPath(this.filePath) : null;
  }

  private syncLeafFileState(): void {
    if (this.filePath) {
      this.leaf.setEphemeralState(this.withFilePath(this.leaf.getEphemeralState()));
    }
  }
}
