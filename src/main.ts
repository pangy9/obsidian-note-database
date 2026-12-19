import { copyPersistedFilters, copyPersistedViewStates } from "./data/FilterRules";
import { RecordReminderService } from "./data/RecordReminderService";
import { buildRecordReminderTestNotice, type ReminderInboxTarget } from "./data/RecordReminderNotice";
import { DesktopReminderNotification, type DesktopReminderPermission, type DesktopReminderTest } from "./data/DesktopReminderNotification";
import { createReminderSettings, normalizeRecordReminderPreferences, normalizeReminderSettings, persistRecordReminderRules, prepareReminderCompletionRename, renameRecordReminderField, type RecordReminderPreferences, type ReminderCompletionRename } from "./data/RecordReminders";
import type { ColumnKeyRename } from "./data/RenameTransaction";
import { RecordReminderSettingsModal, type ReminderRuleModalTarget } from "./views/modals/RecordReminderModal";
import { RecordReminderInbox } from "./views/modals/RecordReminderInbox";
import { clearDatabaseNoteReturn } from "./views/DatabaseNoteReturn";
import type { RecordTitleIconDisplay } from "./views/RecordIconRenderer";
import { App, Component, FuzzySuggestModal, loadMathJax, MarkdownRenderer, MarkdownView, Modal, Plugin, WorkspaceLeaf, Notice, Platform, type TAbstractFile, TFile, normalizePath, parseYaml, setTooltip, stringifyYaml } from "obsidian";
import { makeModalDraggable } from "./views/modals/ModalDrag";
import { buildChangelogMarkdown } from "./data/ReleaseNotes";
import { DataSource } from "./data/DataSource";
import { resolveRecordIconField } from "./data/RecordIcon";
import { appendUntrackedDatabasePaths, sortDatabaseFileEntries } from "./data/DatabaseFileOrder";
import { DatabaseView, DATABASE_VIEW_TYPE } from "./views/DatabaseView";
import { DatabaseFileDashboardView, DATABASE_FILE_VIEW_TYPE } from "./views/DatabaseFileView";
import { SettingsTab, DEFAULT_SETTINGS, createDefaultSettings } from "./settings";
import { applyNewDatabaseDefaults, applyNewViewDisplayWidth, normalizeNewViewDefaults, type NewViewDefaults, type NewViewDisplayWidth } from "./data/NewViewDefaults";
import { normalizeSettingsFolding, persistSettingsFolding, type SettingsFoldingChange } from "./data/SettingsFolding";
import { ColumnDef, ComputedFieldDef, DatabaseConfig, PluginSettings, SortRule, SourceRuleNode, StatusOptionDef, ViewConfig, generateId } from "./data/types";
import {
  createOptionsFromValues,
  getStatusPresetOptions,
  isObsidianTagsKey,
  normalizeStatusPresets,
  resolveDefaultStatusPresetId,
  toMultiSelectValuesForKey,
  toValidObsidianTagValues,
} from "./data/ColumnTypes";
import { EmbeddedDatabaseEntry, EmbeddedDatabaseRenderer } from "./views/EmbeddedDatabaseRenderer";
import { BaseImportColumn, BaseImportConfirmModal } from "./views/modals/BaseImportConfirmModal";
import { BaseImportSelectionError, resolveBaseImportSelection, resolveBasePropertyDisplayName } from "./data/BaseImportView";
import {
  confirmNewDatabasePropertyTypeConflicts,
  prepareNewDatabasePropertyTypeConflictsForCreate,
  MutablePropertyTypeConflictEntry,
} from "./views/PropertyTypeConflictWorkflow";
import { collectComputedFieldSamples, collectFileFrontmatterKeys, inferColumnType, getVaultTags, collectUniqueListValues, collectUniqueStringValues } from "./data/FrontmatterScanner";
import { setLocale, t, getEffectiveLocale } from "./i18n";
import { absorbTypeFilterIntoRules, combineSourceRuleTrees, getPositiveSourceRules, getRequiredSourceRules, isSourceRuleGroup } from "./data/SourceRules";
import { clearVaultPropertyCache, refreshVaultPropertyCache } from "./data/VaultProperties";
import { BASE_FILE_FIELD_KEYS, getFileFieldFixedType, isBaseFileField, isFileFieldKey, isReadonlyFileField } from "./data/FileFields";
import { getFileFieldValue } from "./data/FileFieldObsidian";
import { hasDateTimeValue, parseDateTimeParts } from "./data/DateTimeFormat";
import { linkDatabaseSchemas } from "./data/ColumnConfig";
import { safeString, isRecord } from "./data/SafeString";
import { isElement } from "./views/DomGuards";
import { NOTE_DATABASE_HOVER_LINK_SOURCE } from "./views/HoverLinkPreview";
import { DatabaseComputedSyncService } from "./data/DatabaseComputedSyncService";

/** Parsed view data from a .base file */
interface BaseFileViewData {
  type: string;
  name: string;
  order: string[];
  sort: Array<{ property: string; direction: string }>;
  columnSize: Record<string, number>;
  groupBy?: { property: string; direction: string };
  image?: string;
  imageAspectRatio?: number;
  cardSize?: number;
  imageFit?: "cover" | "contain";
  limit?: number;
  summaries?: Record<string, string>;
  sourceRuleTree?: SourceRuleNode;
  sourceRules?: NonNullable<ViewConfig["sourceRules"]>;
  sourceLogic?: "and" | "or";
  unsupportedFilters?: boolean;
  coordinates?: string;
  markerIcon?: string;
  markerColor?: string;
  [key: string]: unknown;
}


export default class NoteDatabasePlugin extends Plugin {
  settings!: PluginSettings;
  private settingsWriteTail = Promise.resolve();
  dataSource!: DataSource;
  private recordReminderService?: RecordReminderService;
  private desktopReminderNotification?: DesktopReminderNotification;
  private reminderRibbon?: HTMLElement;
  private reminderInbox?: RecordReminderInbox;
  private reminderRules?: RecordReminderSettingsModal;
  private computedSyncService?: DatabaseComputedSyncService;
  private readonly instanceId = generateId();
  private getActiveDbView(): DatabaseView | null {
    const leaf = this.app.workspace.getLeavesOfType(DATABASE_VIEW_TYPE)[0];
    return leaf?.view instanceof DatabaseView ? leaf.view : null;
  }
  private switchingDatabaseFileView = false;
  private markdownDatabaseFileBypass = new WeakMap<WorkspaceLeaf, TFile>();
  private databaseOpenRequest = 0;
  private pendingExplicitOpen?: { request: number; source: TFile | null };
  private currentWorkspaceLeaf: WorkspaceLeaf | null = null;
  /** 防抖 timer，防止 file-open / active-leaf-change / layout-change 同时触发导致重复打开 */
  private pendingDatabaseFileOpen: number | null = null;
  private pendingDatabaseFileOpenFile?: TFile;
  private pendingDatabaseFileOpenLeaf?: WorkspaceLeaf;
  private pendingVaultPropertyRefresh: number | null = null;
  private pendingTabMark: number | null = null;
  private readonly commandNameKeys: Record<string, string> = {
    "show-record-reminders": "reminder.inbox",
    "configure-record-reminders": "reminder.configureDatabase",
    "retry-database-file": "command.retryDatabaseFile",
    "open-dashboard": "command.openDashboard",
    "convert-active-base-to-database": "command.convertBase",
    "show-database-files": "command.showDatabaseFiles",
    "open-quick-form": "command.openQuickForm",
    "import-csv-markdown": "command.importCsvMarkdown",
    "export-current-view-as-csv-markdown-zip": "command.exportCsvMarkdown",
    "undo-last-database-edit": "command.undoDatabaseEdit",
  };

  async onload(): Promise<void> {
    this.registerHoverLinkSource(NOTE_DATABASE_HOVER_LINK_SOURCE, {
      display: "Note Database",
      defaultMod: true,
    });
    // Preload MathJax at startup so inline-markdown `$...$` rendering (renderMath)
    // works on first paint; without this Obsidian throws "MathJax is not defined".
    void loadMathJax();
    // Load and migrate settings with defensive fallback
    try {
      const loaded: unknown = await this.loadData();
      if (isRecord(loaded)) {
        const rawSettings = Object.assign(createDefaultSettings(), loaded as Partial<PluginSettings>);
        const rawSettingsRecord = rawSettings as unknown as Record<string, unknown>;
        rawSettings.recentRecordIcons = Array.isArray(rawSettings.recentRecordIcons)
          ? rawSettings.recentRecordIcons.filter((value): value is string => typeof value === "string").slice(0, 16)
          : [];

        // Migrate old format: settings.views[] → settings.databases[]
        const rawViews = loaded["views"];
        if (Array.isArray(rawViews) && !rawSettingsRecord["databases"]) {
          rawSettingsRecord["databases"] = rawViews.map((v: unknown, i: number) => {
            const defaultView = DEFAULT_SETTINGS.databases[i];
            if (!isRecord(v)) return defaultView || this.createFallbackDatabase();
            // Sanitize the view config
            const schema = v.schema && isRecord(v.schema) ? v.schema : defaultView?.schema || { columns: [], computedFields: [] };
            if (!isRecord(schema) || !schema.columns) schema.columns = defaultView?.schema?.columns || [{ key: "file.name", label: t("defaults.nameColumn"), type: "text" }];
            if (!isRecord(schema) || !schema.computedFields) schema.computedFields = [];
            if (v.columnOrder != null && !Array.isArray(v.columnOrder)) v.columnOrder = undefined;
            if (v.hiddenColumns != null && !Array.isArray(v.hiddenColumns)) v.hiddenColumns = undefined;
            if (v.filters != null && !Array.isArray(v.filters)) v.filters = undefined;
            if (v.filterLogic !== "or") v.filterLogic = "and";
            if (!v.name) v.name = `${t("common.database")} ${i + 1}`;
            if (v.viewType !== "board" && v.viewType !== "gallery" && v.viewType !== "list" && v.viewType !== "chart") v.viewType = "table";
            // Wrap as DatabaseConfig with one ViewConfig child
            const viewCopy = { ...v, id: (v.id as string) || generateId() };
            const migrated = {
              id: generateId(),
              name: v.name as string,
              description: v.description as string | undefined,
              sourceFolder: (v.sourceFolder as string) || "",
              sourceRules: v.sourceRules as NonNullable<ViewConfig["sourceRules"]> | undefined,
              sourceLogic: v.sourceLogic as "and" | "or" | undefined,
              sourceRuleTree: v.sourceRuleTree as SourceRuleNode | undefined,
              newRecordFolder: v.newRecordFolder as string | undefined,
              schema: schema as DatabaseConfig["schema"],
              views: [viewCopy as unknown as ViewConfig],
            } as DatabaseConfig;
            // Legacy `typeFilter` (a special-case filter on the `type` frontmatter field)
            // is absorbed into the source-rule tree, matching the db_view-file migration.
            absorbTypeFilterIntoRules(migrated, v.typeFilter);
            return migrated;
          });
          delete (rawSettings as unknown as Record<string, unknown>)["views"];
        }

        // Sanitize databases array
        if (Array.isArray(rawSettingsRecord["databases"])) {
          rawSettingsRecord["databases"] = rawSettingsRecord["databases"].map((db: unknown) => {
            if (!isRecord(db)) return this.createFallbackDatabase();
            if (!db.id) db.id = generateId();
            if (db.description != null) db.description = safeString(db.description);
            if (!db.views || !Array.isArray(db.views) || (db.views as unknown[]).length === 0) {
              db.views = [this.createDefaultView(db as unknown as DatabaseConfig)];
            }
            const dbViews = db.views as unknown[];
            if (!db.schema) db.schema = (isRecord(dbViews[0]) ? dbViews[0].schema : undefined) || { columns: [], computedFields: [] };
            for (const view of dbViews) {
              if (!isRecord(view)) continue;
              if (view.viewType !== "board" && view.viewType !== "gallery" && view.viewType !== "list" && view.viewType !== "chart") view.viewType = "table";
            }
            return db as unknown as DatabaseConfig;
          });
        }

        // Re-establish shared schema references broken by JSON round-trip.
        // All views within a database must point to the same schema object.
        if (Array.isArray(rawSettingsRecord["databases"])) {
          linkDatabaseSchemas(rawSettingsRecord["databases"] as DatabaseConfig[]);
        }

        if (!rawSettings.databaseFolder) rawSettings.databaseFolder = DEFAULT_SETTINGS.databaseFolder;
        if (!Array.isArray(rawSettings.databaseFileOrder)) rawSettings.databaseFileOrder = [];
        if (typeof rawSettings.databaseFilesAlwaysOpenInNewTab !== "boolean") {
          rawSettings.databaseFilesAlwaysOpenInNewTab = DEFAULT_SETTINGS.databaseFilesAlwaysOpenInNewTab;
        }
        if (typeof rawSettings.databaseFilesPreventDuplicateTabs !== "boolean") {
          rawSettings.databaseFilesPreventDuplicateTabs = DEFAULT_SETTINGS.databaseFilesPreventDuplicateTabs;
        }
        rawSettings.statusPresets = normalizeStatusPresets(rawSettings.statusPresets);
        rawSettings.defaultStatusPresetId = resolveDefaultStatusPresetId(rawSettings.statusPresets, rawSettings.defaultStatusPresetId);
        if (Array.isArray(rawSettingsRecord["databases"])) {
          for (const db of rawSettingsRecord["databases"] as DatabaseConfig[]) {
            const dbPresets = normalizeStatusPresets(db.statusPresets || [], []);
            db.statusPresets = dbPresets;
            const mergedPresets = [...rawSettings.statusPresets, ...dbPresets];
            db.defaultStatusPresetId = db.defaultStatusPresetId
              ? resolveDefaultStatusPresetId(mergedPresets, db.defaultStatusPresetId)
              : undefined;
            for (const view of db.views || []) {
              const viewPresets = normalizeStatusPresets(view.statusPresets || [], []);
              view.statusPresets = viewPresets;
              const viewMergedPresets = [...mergedPresets, ...viewPresets];
              view.defaultStatusPresetId = view.defaultStatusPresetId
                ? resolveDefaultStatusPresetId(viewMergedPresets, view.defaultStatusPresetId)
                : undefined;
            }
          }
        }
        if (!rawSettings.language) rawSettings.language = DEFAULT_SETTINGS.language;
        this.settings = rawSettings;
      } else {
        this.settings = createDefaultSettings();
      }
    } catch (e) {
      console.error("Failed to load settings, using defaults:", e);
      this.settings = createDefaultSettings();
    }
    this.settings.settingsFolding = normalizeSettingsFolding(this.settings.settingsFolding);
    this.settings.newViewDefaults = normalizeNewViewDefaults(this.settings.newViewDefaults);
    this.settings.recordReminders = normalizeReminderSettings(this.settings.recordReminders);
    this.settings.recordReminderPreferences = normalizeRecordReminderPreferences(this.settings.recordReminderPreferences);
    setLocale(this.settings.language);

    // Warm once after layout. An earlier picker can still build the cache on demand.
    clearVaultPropertyCache();

    // Add settings tab
    this.addSettingTab(new SettingsTab(this.app, this));

    // Initialize data source
    this.dataSource = new DataSource(this.app);
    this.dataSource.startListening((eventRef) => this.registerEvent(eventRef));
    this.register(this.dataSource.onDataChanged(({ changes }) => {
      if (!changes.some(change => change.definitionChanged)) return;
      this.scheduleDatabaseTabMark();
      const leaf = this.currentWorkspaceLeaf;
      const file = this.getLeafFile(leaf);
      if (leaf && file && leaf.view.getViewType() === "markdown" && changes.some(change =>
        change.definitionChanged && change.path === file.path && this.dataSource.getDatabaseFileState(file).kind !== "ordinary"
      )) this.scheduleDatabaseFileViewOpen(file, leaf);
    }));
    if (Platform.isDesktopApp) {
      this.desktopReminderNotification = new DesktopReminderNotification(
        () => this.app.workspace.containerEl.ownerDocument.defaultView,
        () => this.getRecordReminderPreferences().enabled && this.getRecordReminderPreferences().desktopSystemNotifications,
        () => {
          let focused = this.app.workspace.containerEl.ownerDocument.hasFocus();
          if (!focused) this.app.workspace.iterateAllLeaves((leaf) => {
            if (leaf.view.containerEl.ownerDocument.hasFocus()) focused = true;
          });
          return focused;
        },
        target => this.showRecordReminders(target),
        {
          getInboxWindow: () => this.reminderInbox?.containerEl.isConnected
            ? this.reminderInbox.containerEl.ownerDocument.defaultView : undefined,
          isActiveWindow: candidate => window.activeWindow === candidate,
          onStatusChange: () => this.app.workspace.trigger("record-reminder-desktop-status-change"),
        },
      );
    }
    this.recordReminderService = new RecordReminderService(this.app, this.dataSource,
      () => this.settings.recordReminders || (this.settings.recordReminders = createReminderSettings()),
      () => this.saveData(this.settings), target => this.showRecordReminders(target), () => this.getRecordReminderPreferences().enabled,
      write => this.enqueueSettingsWrite(write), this.desktopReminderNotification,
      () => this.getRecordReminderPreferences().desktopNotificationPreview);
    this.registerInterval(window.setInterval(() => this.recordReminderService?.tick(), 30000));
    this.registerEvent(this.app.metadataCache.on("resolved", () => this.recordReminderService?.refresh()));
    this.addCommand({
      id: "show-record-reminders", name: t("reminder.inbox"), checkCallback: checking => {
        if (!this.getRecordReminderPreferences().enabled) return false;
        if (!checking) this.showRecordReminders();
        return true;
      },
    });
    this.addCommand({
      id: "configure-record-reminders", name: t("reminder.configureDatabase"), checkCallback: checking => {
        if (!this.getRecordReminderPreferences().enabled) return false;
        const database = this.getActiveReminderDatabase();
        if (!database) return false;
        if (!checking) this.configureRecordReminders(database.id);
        return true;
      },
    });
    this.computedSyncService = new DatabaseComputedSyncService(this.app, this.dataSource);
    this.registerEvent(this.app.metadataCache.on("resolved", () => this.scheduleVaultPropertyCacheRefresh()));
    this.registerEvent(this.app.metadataCache.on("resolved", () => this.migrateDatabaseFileOrderOnce()));
    this.registerEvent(this.app.workspace.on("file-open", (file) => {
      if (file instanceof TFile) this.scheduleDatabaseFileViewOpen(file);
      this.scheduleDatabaseTabMark();
    }));
    this.registerEvent(this.app.workspace.on("active-leaf-change", (leaf) => {
      if (leaf !== this.currentWorkspaceLeaf) this.databaseOpenRequest++;
      this.currentWorkspaceLeaf = leaf;
      if (leaf && this.isDatabasePluginLeaf(leaf)) return;
      const file = this.getLeafFile(leaf) || this.app.workspace.getActiveFile();
      if (file instanceof TFile) this.scheduleDatabaseFileViewOpen(file, leaf || undefined);
    }));
    this.registerEvent(this.app.workspace.on("layout-change", () => {
      this.scheduleDatabaseTabMark();
      if (this.isDatabasePluginLeaf(this.currentWorkspaceLeaf)) return;
      const file = this.app.workspace.getActiveFile();
      if (file instanceof TFile) this.scheduleDatabaseFileViewOpen(file);
    }));
    this.registerEvent(this.app.metadataCache.on("changed", (file) => {
      if (file.extension !== "md") return;
      this.scheduleVaultPropertyCacheRefresh();
      this.scheduleDatabaseTabMark();
      if (this.isDatabasePluginLeaf(this.currentWorkspaceLeaf)) return;
      const activeFile = this.app.workspace.getActiveFile();
      if (activeFile instanceof TFile && activeFile.path === file.path) {
        this.scheduleDatabaseFileViewOpen(file);
      }
    }));
    // Only Markdown supplies properties. Keep folder changes and renames out of Markdown.
    const refreshForFile = (file: TAbstractFile, oldPath?: string) => {
      if (!(file instanceof TFile) || file.extension.toLowerCase() === "md" || oldPath?.toLowerCase().endsWith(".md")) {
        this.scheduleVaultPropertyCacheRefresh();
      }
    };
    this.registerEvent(this.app.vault.on("create", refreshForFile));
    this.registerEvent(this.app.vault.on("delete", (file) => {
      this.scheduleDatabaseTabMark();
      refreshForFile(file);
    }));
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
      this.scheduleDatabaseTabMark();
      refreshForFile(file, oldPath);
    }));
    this.registerDomEvent(window.activeDocument, "click", (event) => {
      this.handleDatabaseFileExplorerClick(event);
    }, { capture: true });
    this.app.workspace.onLayoutReady(() => {
      this.scheduleVaultPropertyCacheRefresh();
      this.computedSyncService?.requestAll();
      this.recordReminderService?.tick();
      void this.maybeShowChangelog();
      if (this.isDatabasePluginLeaf(this.currentWorkspaceLeaf)) {
        this.markDatabaseFilesInExplorer();
        return;
      }
      const file = this.app.workspace.getActiveFile();
      if (file instanceof TFile) this.scheduleDatabaseFileViewOpen(file);
      this.markDatabaseFilesInExplorer();
      // Migrate legacy settings-based databases to files
      const legacyDatabases = this.getLegacySettingsDatabases();
      if (!this.settings.databasesMigrated && legacyDatabases.length > 0) {
        void this.migrateDatabasesToFiles();
      }
    });

    // Register database view
    this.registerView(
      DATABASE_VIEW_TYPE,
      (leaf: WorkspaceLeaf) => {
        return new DatabaseView(
          leaf,
          this.dataSource,
          this.settings.databaseFileOrder || [],
          this.settings.databaseFolder || DEFAULT_SETTINGS.databaseFolder,
          this.settings.statusPresets || DEFAULT_SETTINGS.statusPresets,
          this.settings.defaultStatusPresetId,
          () => this.saveSettings()
        );
      }
    );
    this.registerView(
      DATABASE_FILE_VIEW_TYPE,
      (leaf: WorkspaceLeaf) => {
        const state = leaf.getViewState();
        const filePath = (state.state as Record<string, unknown>)?.file as string || "";
        return new DatabaseFileDashboardView(
          leaf,
          this.dataSource,
          filePath,
          this.settings.databaseFolder || DEFAULT_SETTINGS.databaseFolder,
          this.settings.statusPresets || DEFAULT_SETTINGS.statusPresets,
          this.settings.defaultStatusPresetId,
          () => this.saveSettings(),
          file => this.openDatabaseFileAsMarkdown(file, leaf),
        );
      }
    );

    // Add ribbon icon to open the view as a tab (like Kanban plugin)
    this.addRibbonIcon("database", t("app.name"), async () => {
      await this.openDashboard();
    }).addClass("note-database-ribbon-action");

    this.syncRecordReminderRibbon();

    this.addCommand({
      id: "retry-database-file",
      name: t("command.retryDatabaseFile"),
      callback: async () => {
        const leaf = this.currentWorkspaceLeaf ?? this.app.workspace.getMostRecentLeaf();
        const file = this.getLeafFile(leaf);
        if (!(file instanceof TFile) || file.extension !== "md") return;
        if (leaf) this.markdownDatabaseFileBypass.delete(leaf);
        const state = await this.dataSource.verifyDatabaseFile(file, true);
        if (leaf !== (this.currentWorkspaceLeaf ?? this.app.workspace.getMostRecentLeaf()) || this.getLeafFile(leaf) !== file) return;
        if (state.kind === "ordinary") new Notice(t("recovery.ordinary"));
        else if (leaf) await this.openDatabaseFileViewIfNeeded(file, leaf);
      },
    });
    this.addCommand({
      id: "open-dashboard",
      name: t("command.openDashboard"),
      callback: async () => {
        await this.openDashboard();
      },
    });
    this.addCommand({
      id: "convert-active-base-to-database",
      name: t("command.convertBase"),
      callback: async () => {
        await this.convertBaseFromCommand();
      },
    });
    this.addCommand({
      id: "show-database-files",
      name: t("command.showDatabaseFiles"),
      callback: () => this.showDatabaseFiles(),
    });
    this.addCommand({
      id: "open-quick-form",
      name: t("command.openQuickForm"),
      callback: async () => {
        await this.openQuickFormCommand();
      },
    });
    this.addCommand({
      id: "import-csv-markdown",
      name: t("command.importCsvMarkdown"),
      callback: async () => {
        await this.importCsvMarkdownFiles();
      },
    });
    this.addCommand({
      id: "export-current-view-as-csv-markdown-zip",
      name: t("command.exportCsvMarkdown"),
      callback: async () => {
        await this.exportCurrentViewAsCsvMarkdownZip();
      },
    });
    this.addCommand({
      id: "undo-last-database-edit",
      name: t("command.undoDatabaseEdit"),
      callback: async () => {
        await this.getActiveDatabaseView()?.undoLastEdit();
      },
    });

    this.registerMarkdownCodeBlockProcessor("note-database", (source, el, ctx) => {
      ctx.addChild(new EmbeddedDatabaseRenderer(
        this.app,
        el,
        this.dataSource,
        () => this.getEmbeddedDatabaseEntries(),
        source,
        ctx.sourcePath,
        () => ctx.getSectionInfo(el),
        () => this.saveSettings(),
        "codeblock",
        this.settings.databaseFolder || DEFAULT_SETTINGS.databaseFolder,
        this.settings.embeddedDatabaseReadOnly !== false,
        () => this.settings.showDatabaseIcon !== false,
        () => this.settings.settingsFolding,
        (databaseId, change, reverse) => this.renameReminderCompletionOptions(databaseId, change, reverse),
        () => this.settings.showToolbarBadges !== false,
      ));
    });
    this.registerMarkdownCodeBlockProcessor("database-view", (source, el, ctx) => {
      ctx.addChild(new EmbeddedDatabaseRenderer(
        this.app,
        el,
        this.dataSource,
        () => this.getEmbeddedDatabaseEntries(),
        source,
        ctx.sourcePath,
        () => ctx.getSectionInfo(el),
        () => this.saveSettings(),
        "codeblock",
        this.settings.databaseFolder || DEFAULT_SETTINGS.databaseFolder,
        this.settings.embeddedDatabaseReadOnly !== false,
        () => this.settings.showDatabaseIcon !== false,
        () => this.settings.settingsFolding,
        (databaseId, change, reverse) => this.renameReminderCompletionOptions(databaseId, change, reverse),
        () => this.settings.showToolbarBadges !== false,
      ));
    });
    window.setTimeout(() => this.markDatabaseFileTabs(), 1000);
  }

  private async maybeShowChangelog(): Promise<void> {
    if (this.settings.lastChangelogVersion === this.manifest.version) return;
    // 先捕获旧版本再落盘：弹窗按 (旧版本, 当前版本] 区间展示期间全部更新。
    const previousVersion = this.settings.lastChangelogVersion || undefined;
    this.settings.lastChangelogVersion = this.manifest.version;
    await this.saveSettings();
    const modal = new Modal(this.app);
    modal.titleEl.setText(`Note Database ${this.manifest.version}`);
    makeModalDraggable(modal, modal.titleEl);
    modal.contentEl.addClass("note-database-changelog");
    const component = new Component();
    modal.onClose = () => component.unload();
    const notesEl = modal.contentEl.createDiv("note-database-changelog-notes");
    modal.contentEl.createEl("a", {
      cls: "note-database-changelog-link",
      text: t("changelog.viewPluginPage"),
      attr: { href: "obsidian://show-plugin?id=note-database" },
    });
    modal.open();
    const changelogMarkdown = buildChangelogMarkdown(previousVersion, this.manifest.version, getEffectiveLocale());
    void MarkdownRenderer.render(this.app, changelogMarkdown, notesEl, "", component);
  }

  /**
   * 防抖调度：取消前一个待执行的定时器，只保留最后一次调用。
   * 解决 file-open / active-leaf-change / layout-change 三个事件
   * 在同一用户操作中同时触发导致重复打开数据库文件视图的问题。
   */
  private scheduleDatabaseFileViewOpen(file: TFile, leaf?: WorkspaceLeaf, delay = 0): void {
    if (this.pendingDatabaseFileOpen !== null) {
      window.clearTimeout(this.pendingDatabaseFileOpen);
    }
    if (file.extension !== "md") {
      this.pendingDatabaseFileOpen = null;
      this.pendingDatabaseFileOpenFile = undefined;
      this.pendingDatabaseFileOpenLeaf = undefined;
      return;
    }
    const previousFile = this.pendingDatabaseFileOpenFile;
    this.pendingDatabaseFileOpenFile = file;
    if (leaf || !previousFile || previousFile.path !== file.path) {
      this.pendingDatabaseFileOpenLeaf = leaf;
    }
    this.pendingDatabaseFileOpen = window.setTimeout(() => {
      const pendingFile = this.pendingDatabaseFileOpenFile;
      const pendingLeaf = this.pendingDatabaseFileOpenLeaf;
      this.pendingDatabaseFileOpen = null;
      this.pendingDatabaseFileOpenFile = undefined;
      this.pendingDatabaseFileOpenLeaf = undefined;
      if (pendingFile) void this.openDatabaseFileViewIfNeeded(pendingFile, pendingLeaf);
    }, delay);
  }

  private scheduleVaultPropertyCacheRefresh(delay = 250): void {
    if (this.pendingVaultPropertyRefresh !== null) {
      window.clearTimeout(this.pendingVaultPropertyRefresh);
    }
    this.pendingVaultPropertyRefresh = window.setTimeout(() => {
      this.pendingVaultPropertyRefresh = null;
      refreshVaultPropertyCache(this.app);
    }, delay);
  }

  private async openDatabaseFileViewIfNeeded(file: TFile, targetLeaf?: WorkspaceLeaf): Promise<void> {
    if (this.switchingDatabaseFileView || file.extension !== "md" ||
        this.pendingExplicitOpen?.source === file) return;
    if (targetLeaf && this.isDatabasePluginLeaf(targetLeaf)) return;
    const path = file.path;
    const request = this.databaseOpenRequest;
    const openedLeaf = targetLeaf || this.findOpenedMarkdownLeaf(path);
    if (!openedLeaf || this.getLeafFile(openedLeaf) !== file || this.markdownDatabaseFileBypass.get(openedLeaf) === file) return;
    this.markdownDatabaseFileBypass.delete(openedLeaf);
    if (!(await this.isDatabaseViewFile(file))) return;
    if (request !== this.databaseOpenRequest || this.getLeafFile(openedLeaf) !== file ||
      file.path !== path || this.app.vault.getAbstractFileByPath(path) !== file ||
      (this.currentWorkspaceLeaf && this.currentWorkspaceLeaf !== openedLeaf)) return;
    const duplicateLeaf = this.shouldPreventDuplicateDatabaseFileTabs()
      ? this.findMatchingDatabaseFileLeaf(file.path)
      : null;
    if (duplicateLeaf && duplicateLeaf !== openedLeaf) {
      await this.revealDatabaseFileLeaf(duplicateLeaf);
      this.detachOpenedDuplicateLeaf(openedLeaf, file.path);
      return;
    }

    const leaf = openedLeaf;
    if (!leaf || leaf.view.getViewType() === DATABASE_FILE_VIEW_TYPE) return;
    const leafFile = this.getLeafFile(leaf);
    if (leafFile instanceof TFile && leafFile.path !== file.path) return;
    if (!(leaf.view instanceof MarkdownView) && leaf.view.getViewType() !== "markdown") return;
    this.switchingDatabaseFileView = true;
    try {
      await leaf.setViewState({
        type: DATABASE_FILE_VIEW_TYPE,
        state: { file: file.path },
        active: true,
      });
    } finally {
      this.switchingDatabaseFileView = false;
    }
  }

  /**
   * Reuse the existing database-file tab before Obsidian creates a fresh leaf.
   * This only handles plain file-explorer clicks; other open flows keep using
   * the normal file-open conversion fallback above.
   */
  private handleDatabaseFileExplorerClick(event: MouseEvent): void {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.shiftKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey
    ) {
      return;
    }

    const path = this.getFileExplorerClickPath(event);
    if (!path) return;

    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile) || file.extension !== "md" || this.dataSource.getDatabaseFileState(file).kind === "ordinary") return;

    event.preventDefault();
    event.stopImmediatePropagation();
    void this.openDatabaseFileView(file);
  }

  /** Extract the clicked vault path from Obsidian's file explorer tree item. */
  private getFileExplorerClickPath(event: MouseEvent): string | null {
    const target = event.target;
    if (!isElement(target)) return null;

    const titleEl = target.closest(".nav-file-title");
    if (!titleEl) return null;

    const path = titleEl.getAttribute("data-path");
    return path && path.trim() ? path : null;
  }

  /** Find an already-open database file tab for the same vault path. */
  private findMatchingDatabaseFileLeaf(path: string): WorkspaceLeaf | null {
    const leaves = this.app.workspace.getLeavesOfType(DATABASE_FILE_VIEW_TYPE);
    return leaves.find((leaf) => leaf.getViewState().state?.file === path) || null;
  }

  private shouldAlwaysOpenDatabaseFilesInNewTab(): boolean {
    return this.settings.databaseFilesAlwaysOpenInNewTab === true;
  }

  private shouldPreventDuplicateDatabaseFileTabs(): boolean {
    return this.settings.databaseFilesPreventDuplicateTabs !== false;
  }

  /** Switch a database-file tab to the requested database file without creating a new tab. */
  private async reuseDatabaseFileLeaf(leaf: WorkspaceLeaf, path: string): Promise<void> {
    try {
      await leaf.setViewState({
        type: DATABASE_FILE_VIEW_TYPE,
        state: { file: path },
        active: true,
      });
      await this.app.workspace.revealLeaf(leaf);
      this.markDatabaseFileTabs();
    } catch (error) {
      console.error("Note Database: failed to reuse database file tab", error);
      new Notice(t("errors.updateFailed", { error: String(error) }));
    }
  }

  private async revealDatabaseFileLeaf(leaf: WorkspaceLeaf): Promise<void> {
    await this.app.workspace.revealLeaf(leaf);
    this.markDatabaseFileTabs();
  }

  private detachOpenedDuplicateLeaf(leaf: WorkspaceLeaf | null | undefined, path: string): void {
    if (!leaf || leaf.view.getViewType() === DATABASE_FILE_VIEW_TYPE) return;
    const leafFile = this.getLeafFile(leaf);
    if (!(leafFile instanceof TFile) || leafFile.path !== path) return;
    leaf.detach();
  }

  private findOpenedMarkdownLeaf(path: string): WorkspaceLeaf | null {
    let match: WorkspaceLeaf | null = null;
    this.app.workspace.iterateAllLeaves((leaf) => {
      if (match) return;
      const file = this.getLeafFile(leaf);
      if (file instanceof TFile && file.path === path && leaf.view.getViewType() === "markdown") {
        match = leaf;
      }
    });
    return match;
  }

  private async isDatabaseViewFile(file: TFile): Promise<boolean> {
    // Known damaged files get a recovery view, never a default database.
    return (await this.dataSource.verifyDatabaseFile(file)).kind !== "ordinary";
  }

  private getLeafFile(leaf: WorkspaceLeaf | null | undefined): TFile | null {
    const file = (leaf?.view as { file?: unknown } | undefined)?.file;
    return file instanceof TFile ? file : null;
  }

  private isDatabasePluginLeaf(leaf: WorkspaceLeaf | null | undefined): boolean {
    const viewType = leaf?.view?.getViewType();
    return viewType === DATABASE_VIEW_TYPE || viewType === DATABASE_FILE_VIEW_TYPE;
  }

  private async openDatabaseFileAsMarkdown(file: TFile, leaf: WorkspaceLeaf): Promise<void> {
    this.markdownDatabaseFileBypass.set(leaf, file);
    await leaf.setViewState({
      type: "markdown",
      state: { file: file.path, mode: "source" },
      active: true,
    });
  }

  /** Open the dashboard view in the main content area as a new tab */
  async openDashboard(): Promise<void> {
    const leaves = this.app.workspace.getLeavesOfType(DATABASE_VIEW_TYPE);
    if (leaves.length > 0) {
      void this.app.workspace.revealLeaf(leaves[0]);
      return;
    }
    const leaf = this.app.workspace.getLeaf("tab");
    if (!leaf) {
      new Notice(t("notice.cannotCreateTab"));
      return;
    }
    await leaf.setViewState({
      type: DATABASE_VIEW_TYPE,
      active: true,
    });
    await this.app.workspace.revealLeaf(leaf);
  }

  /** Open the dashboard and switch to a specific file database. */
  async openDashboardReference(sourcePath: string): Promise<void> {
    await this.openDashboard();
    this.getActiveDbView()?.openViewReference(sourcePath);
  }

  /** Open a database definition file directly as the plugin file view. */
  async openDatabaseFileView(file: TFile): Promise<void> {
    const path = file.path;
    // A layout event from the old tab is not a new user navigation.
    const request = ++this.databaseOpenRequest;
    const sourceLeaf = this.currentWorkspaceLeaf ?? this.app.workspace.getMostRecentLeaf();
    const source = this.getLeafFile(sourceLeaf);
    this.pendingExplicitOpen = { request, source };
    let database: boolean;
    try {
      database = file.extension === "md" && await this.isDatabaseViewFile(file);
    } finally {
      if (this.pendingExplicitOpen?.request === request) this.pendingExplicitOpen = undefined;
    }
    if (request !== this.databaseOpenRequest || this.getLeafFile(sourceLeaf) !== source ||
        sourceLeaf !== (this.currentWorkspaceLeaf ?? this.app.workspace.getMostRecentLeaf()) ||
        file.path !== path || this.app.vault.getAbstractFileByPath(path) !== file) return;
    if (!database) {
      await this.app.workspace.getLeaf("tab").openFile(file);
      return;
    }

    const reusableLeaf = this.shouldPreventDuplicateDatabaseFileTabs()
      ? this.findMatchingDatabaseFileLeaf(file.path)
      : null;
    if (reusableLeaf) {
      await this.reuseDatabaseFileLeaf(reusableLeaf, file.path);
      return;
    }

    const leaf = this.getDatabaseFileOpenLeaf();
    await leaf.setViewState({
      type: DATABASE_FILE_VIEW_TYPE,
      state: { file: file.path },
      active: true,
    });
    await this.app.workspace.revealLeaf(leaf);
    this.markDatabaseFileTabs();
  }

  private getDatabaseFileOpenLeaf(): WorkspaceLeaf {
    if (this.shouldAlwaysOpenDatabaseFilesInNewTab()) {
      return this.app.workspace.getLeaf("tab");
    }
    const recent = this.app.workspace.getMostRecentLeaf();
    // Protect dashboard / database-file plugin views: if the most-recent leaf is
    // one of ours, open the database file in a new tab instead of overwriting it.
    if (recent && this.isDatabasePluginLeaf(recent)) {
      return this.app.workspace.getLeaf("tab");
    }
    return recent || this.app.workspace.getLeaf(false);
  }

  /** Notify the database view and status bar that settings have changed */
  notifyViewSettingsChanged(): void {
    this.app.workspace.trigger("note-database-embedded-readonly-change", this.settings.embeddedDatabaseReadOnly !== false);
    const order = this.settings.databaseFileOrder || [];
    const presets = this.settings.statusPresets || DEFAULT_SETTINGS.statusPresets;
    const defaultPresetId = this.settings.defaultStatusPresetId;
    const databaseFolder = this.settings.databaseFolder || DEFAULT_SETTINGS.databaseFolder;
    // 通知所有已打开的 dashboard 与 database-file 视图，不只活跃的那个；
    // databaseFolder 等设置变更必须同步到每个已打开视图，否则需关闭重开才生效。
    const leaves = [
      ...this.app.workspace.getLeavesOfType(DATABASE_VIEW_TYPE),
      ...this.app.workspace.getLeavesOfType(DATABASE_FILE_VIEW_TYPE),
    ];
    for (const leaf of leaves) {
      if (leaf.view instanceof DatabaseView) {
        leaf.view.updateConfigs(order, presets, defaultPresetId, databaseFolder);
      }
    }
  }

  refreshCommandNames(): void {
    this.syncRecordReminderRibbon();
    type AppCommands = { commands?: Record<string, { name?: string }> };
    const appInternal = this.app as unknown as { commands?: AppCommands };
    const commands = appInternal.commands?.commands;
    if (!commands) return;
    for (const [commandId, key] of Object.entries(this.commandNameKeys)) {
      const command = commands[`${this.manifest.id}:${commandId}`];
      // Registration adds the prefix automatically; these are the already-registered names.
      if (command) command.name = `${this.manifest.name}: ${t(key)}`;
    }
  }

  getRecordReminderPreferences(): RecordReminderPreferences {
    return normalizeRecordReminderPreferences(this.settings.recordReminderPreferences);
  }

  getDesktopReminderPermission(): DesktopReminderPermission {
    return this.desktopReminderNotification?.permission() ?? "unavailable";
  }

  hasVerifiedDesktopReminder(): boolean {
    return this.desktopReminderNotification?.hasVerifiedDelivery() ?? false;
  }

  async sendDesktopReminderTest(onError: () => void, onVerified: () => void): Promise<DesktopReminderTest> {
    const message = buildRecordReminderTestNotice(this.getRecordReminderPreferences().desktopNotificationPreview);
    return await this.desktopReminderNotification?.sendTest(message.title, message.body, onError, onVerified) ?? "unavailable";
  }

  async setRecordReminderPreference(key: keyof RecordReminderPreferences, value: boolean): Promise<void> {
    if (key === "desktopSystemNotifications" && value) void this.desktopReminderNotification?.requestPermission();
    let changed = false;
    await this.enqueueSettingsWrite(async () => {
      const previous = this.getRecordReminderPreferences();
      if (previous[key] === value) return;
      const next = { ...previous, [key]: value };
      await this.saveData({ ...this.settings, recordReminderPreferences: next });
      this.settings.recordReminderPreferences = next;
      changed = true;
    });
    if (!changed) return;
    if (key === "desktopNotificationPreview" && !value) this.desktopReminderNotification?.close(true);
    this.syncRecordReminderRibbon();
    this.app.workspace.trigger("record-reminder-preferences-change");
    if (key === "enabled" && !this.getRecordReminderPreferences().enabled) this.closeReminderWindows();
    if (key === "enabled" || key === "desktopSystemNotifications") this.recordReminderService?.tick();
  }

  private syncRecordReminderRibbon(): void {
    const prefs = this.getRecordReminderPreferences();
    const show = prefs.enabled && prefs.showInboxRibbon;
    if (show && !this.reminderRibbon) {
      this.reminderRibbon = this.addRibbonIcon("bell", t("reminder.inbox"), () => this.showRecordReminders());
      this.reminderRibbon.addClass("note-database-ribbon-action");
    }
    if (!this.reminderRibbon) return;
    this.reminderRibbon.hidden = !show;
    this.reminderRibbon.style.display = show ? "" : "none";
    this.reminderRibbon.setAttribute("aria-label", t("reminder.inbox"));
    setTooltip(this.reminderRibbon, t("reminder.inbox"), { placement: "right" });
  }

  private getActiveReminderDatabase(): DatabaseConfig | undefined {
    const path = this.app.workspace.getActiveViewOfType(DatabaseView)?.getCurrentEntryPath();
    return path ? this.dataSource.getViewDefFiles().find(entry => entry.file.path === path)?.config : undefined;
  }

  getReminderConfigurationAction(database: DatabaseConfig, view?: ViewConfig): { label: string; open: () => void } | undefined {
    const { enabled, showDatabaseToolbar } = this.getRecordReminderPreferences();
    if (!enabled || !showDatabaseToolbar) return;
    return { label: t("reminder.configureDatabase"), open: () =>
      this.configureRecordReminders(database.id, undefined, this.getReminderRecordIcons(database, view)) };
  }

  private getReminderRecordIcons(database: DatabaseConfig, view?: ViewConfig): RecordTitleIconDisplay | undefined {
    if (!view) return;
    const field = resolveRecordIconField(database, view);
    return {
      visible: view.showRecordIcon === true,
      tokenForFile: (file: TFile): unknown => field ? this.app.metadataCache.getFileCache(file)?.frontmatter?.[field] : undefined,
    };
  }

  showRecordReminders(target?: ReminderInboxTarget): void {
    if (!this.recordReminderService || !this.getRecordReminderPreferences().enabled) return;
    if (this.reminderInbox?.containerEl.isConnected) {
      if (!this.reminderInbox.present(target)) this.reminderRules?.close();
      return;
    }
    this.reminderInbox = new RecordReminderInbox(this.app, this.recordReminderService,
      (databaseId, ruleId, onClose) => this.configureRecordReminders(databaseId, { ruleId, onClose }), target);
    this.reminderInbox.open();
  }

  private configureRecordReminders(databaseId: string, target?: ReminderRuleModalTarget, icons?: RecordTitleIconDisplay): boolean {
    if (!this.getRecordReminderPreferences().enabled) return false;
    const settings = this.settings.recordReminders || (this.settings.recordReminders = createReminderSettings());
    if (target && (!settings.rules.some(rule => rule.id === target.ruleId && rule.databaseId === databaseId)
      || !this.dataSource.getViewDefFiles().some(entry => entry.config.id === databaseId))) return false;
    if (this.reminderRules?.containerEl.isConnected) this.reminderRules.close();
    this.reminderRules = new RecordReminderSettingsModal(this.app, this.dataSource, databaseId, settings,
      (draft, expected) => this.enqueueSettingsWrite(() => persistRecordReminderRules(settings, databaseId, draft,
        next => this.saveData({ ...this.settings, recordReminders: next }), Date.now(), expected)),
      () => this.recordReminderService?.tick(), target, icons);
    this.reminderRules.open();
    return true;
  }

  async renameReminderField({ databaseId, oldKey, newKey }: ColumnKeyRename): Promise<void> {
    await this.enqueueSettingsWrite(async () => {
      const settings = this.settings.recordReminders;
      if (!settings) return;
      const shifted = new Set(settings.rules.filter(rule => rule.databaseId === databaseId && rule.dateField === oldKey).map(rule => rule.id));
      const rollback = renameRecordReminderField(settings, databaseId, oldKey, newKey);
      if (!rollback) return;
      try { await this.saveData(this.settings); }
      catch (error) { rollback(); throw error; }
      this.recordReminderService?.remapAnnouncedDateField(databaseId, oldKey, newKey, shifted);
    });
    try { this.recordReminderService?.refresh(); }
    catch (error) { console.error("Note Database: could not refresh reminders after a property rename", error); }
  }

  async renameReminderCompletionOptions(databaseId: string, change: ReminderCompletionRename, reverse = false): Promise<void> {
    await this.enqueueSettingsWrite(async () => {
      const settings = this.settings.recordReminders;
      if (!settings) return;
      const { rules, history } = prepareReminderCompletionRename(settings.rules, databaseId, change, reverse);
      if (rules !== settings.rules) {
        await this.saveData({ ...this.settings, recordReminders: { ...settings, rules } });
        settings.rules = rules;
      }
      change.history = history;
    });
    try { this.recordReminderService?.refresh(); }
    catch (error) { console.error("Note Database: could not refresh reminders after an option rename", error); }
  }

  private closeReminderWindows(): void {
    if (this.reminderInbox?.containerEl.isConnected) this.reminderInbox.close();
    if (this.reminderRules?.containerEl.isConnected) this.reminderRules.close();
    this.reminderInbox = undefined;
    this.reminderRules = undefined;
  }

  private enqueueSettingsWrite<T>(write: () => Promise<T>): Promise<T> {
    const next = this.settingsWriteTail.then(write);
    // A failed write must not prevent a retry or saves from other features.
    this.settingsWriteTail = next.then(() => {}, () => {});
    return next;
  }

  saveSettingsFolding(change: SettingsFoldingChange): Promise<void> {
    return this.enqueueSettingsWrite(async () => {
      await persistSettingsFolding(this.settings, change, next => this.saveData(next));
    });
  }

  saveNewViewDefaults(draft: NewViewDefaults): Promise<void> {
    return this.enqueueSettingsWrite(async () => {
      const next = normalizeNewViewDefaults(draft);
      // The popover cannot edit or reset the toolbar preference, even from a stale draft.
      const width = this.settings.newViewDefaults?.shared.displayWidth;
      if (width === undefined) delete next.shared.displayWidth;
      else next.shared.displayWidth = width;
      await this.saveData({ ...this.settings, newViewDefaults: next });
      this.settings.newViewDefaults = next;
    });
  }

  saveNewViewDisplayWidth(width: NewViewDisplayWidth): Promise<void> {
    return this.enqueueSettingsWrite(async () => {
      const next = normalizeNewViewDefaults(this.settings.newViewDefaults);
      if (next.shared.displayWidth === width) return;
      next.shared.displayWidth = width;
      await this.saveData({ ...this.settings, newViewDefaults: next });
      this.settings.newViewDefaults = next;
    });
  }

  async saveSettings(): Promise<void> {
    await this.enqueueSettingsWrite(() => this.saveData(this.settings));
    this.notifyViewSettingsChanged();
  }

  showDatabaseFiles(): void {
    // 打开插件设置界面，定位到数据库列表分组
    type AppSetting = { open?: () => void; openTabById?: (id: string) => void };
    const appInternal = this.app as unknown as { setting?: AppSetting };
    const setting = appInternal.setting;
    if (setting) {
      setting.open?.();
      setting.openTabById?.(this.manifest.id);
      // 等待 DOM 渲染后滚动到数据库列表分组
      window.requestAnimationFrame(() => {
        const el = window.activeDocument.getElementById("db-settings-database-group");
        if (el) {
          el.scrollIntoView({ behavior: "smooth", block: "start" });
        }
      });
    }
  }

/** 命令面板入口：优先活跃视图直开；否则选库 → 复用已打开 leaf / 打开文件视图 → 校验身份后开表单。 */
private async openQuickFormCommand(): Promise<void> {
  // getActiveDbView() 返回第一个 Dashboard leaf，不代表用户当前所在的标签页。
  const active = this.app.workspace.getActiveViewOfType(DatabaseView);
  if (active) {
    active.openQuickFormModal();
    return;
  }
  const entries = this.dataSource.getViewDefFiles();
  if (entries.length === 0) {
    new Notice(t("settings.databaseFiles.emptyHint"));
    return;
  }
  const picked = await new Promise<{ file: TFile } | null>((resolve) => {
    new DatabasePickerModal(this.app, entries, (entry) => resolve(entry), () => resolve(null)).open();
  });
  if (!picked) return;
  const existing = this.findOpenDatabaseFileView(picked.file.path);
  if (existing) {
    existing.openQuickFormModal();
    return;
  }
  await this.openDatabaseFileView(picked.file);
  const view = this.findOpenDatabaseFileView(picked.file.path);
  if (!view || this.app.workspace.getActiveViewOfType(DatabaseView) !== view || view.getCurrentEntryPath() !== picked.file.path) {
    new Notice(t("form.targetUnavailable"));
    return;
  }
  view.openQuickFormModal();
}

/** 在已打开的数据库文件视图中按路径找实例（命令入口不盲取第一个 leaf）。 */
private findOpenDatabaseFileView(sourcePath: string): DatabaseView | null {
  for (const leaf of this.app.workspace.getLeavesOfType(DATABASE_FILE_VIEW_TYPE)) {
    const view = leaf.view as unknown as DatabaseView;
    if (typeof view.getCurrentEntryPath === "function" && view.getCurrentEntryPath() === sourcePath) {
      return leaf.view instanceof DatabaseView ? view : null;
    }
  }
  return null;
  }

  /**
   * 一次性排序迁移（升级零感知）：把现有库的当前显示顺序（已记录索引序 + 未记录
   * 字典序）固化进 databaseFileOrder；此后新建的库按创建时间追加末尾。
   */
  private migrateDatabaseFileOrderOnce(): void {
    if (this.settings.databaseFileOrderMigrated) return;
    this.settings.databaseFileOrderMigrated = true;
    const paths = this.dataSource.getViewDefFiles().map((entry) => entry.file.path);
    this.settings.databaseFileOrder = appendUntrackedDatabasePaths(this.settings.databaseFileOrder || [], paths);
    void this.saveSettings();
  }

  private getEmbeddedDatabaseEntries(): EmbeddedDatabaseEntry[] {
    const entries: EmbeddedDatabaseEntry[] = [];
    for (const entry of sortDatabaseFileEntries(this.dataSource.getViewDefFiles(), this.settings.databaseFileOrder || [])) {
      entries.push({ config: entry.config, sourcePath: entry.file.path });
    }
    return entries;
  }

  private getActiveDatabaseView(): DatabaseView | null {
    const viewTypes = [DATABASE_VIEW_TYPE, DATABASE_FILE_VIEW_TYPE];
    // 1. Prefer the truly active leaf across BOTH view types — otherwise a
    //    background dashboard would be returned (via the per-type fallback below)
    //    when a database-file view is the actual active view.
    for (const viewType of viewTypes) {
      for (const leaf of this.app.workspace.getLeavesOfType(viewType)) {
        if ((leaf as unknown as { active?: boolean }).active && leaf.view instanceof DatabaseView) {
          return leaf.view;
        }
      }
    }
    // 2. Fallback: any existing leaf of either type.
    for (const viewType of viewTypes) {
      const leaves = this.app.workspace.getLeavesOfType(viewType);
      if (leaves.length > 0 && leaves[0].view instanceof DatabaseView) {
        return leaves[0].view;
      }
    }
    return null;
  }

  private getDefaultStatusOptions(): StatusOptionDef[] {
    const presets = normalizeStatusPresets(this.settings.statusPresets);
    return getStatusPresetOptions(presets, this.settings.defaultStatusPresetId);
  }

  private getDefaultStatusPresetId(): string | undefined {
    const presets = normalizeStatusPresets(this.settings.statusPresets);
    return resolveDefaultStatusPresetId(presets, this.settings.defaultStatusPresetId);
  }

  private async convertBaseToDatabase(file: TFile): Promise<void> {
    const source = await this.app.vault.read(file);
    let config: DatabaseConfig;
    let inferredColumns: BaseImportColumn[];
    let mapViewDowngraded = false;
    try {
      ({ config, inferredColumns, mapViewDowngraded } = this.createConfigFromBase(file, source));
    } catch (error) {
      console.warn("Note Database: failed to convert .base filters", error);
      new Notice(error instanceof Error ? error.message : String(error));
      return;
    }
    if (mapViewDowngraded) new Notice(t("notice.baseMapViewDowngraded"));

    // Show confirmation modal for column type review
    const confirmed = await new BaseImportConfirmModal(this.app, inferredColumns).openAndWait();
    if (!confirmed) {
      new Notice(t("notice.importCancelled"));
      return;
    }
    const selectedKeys = new Set(confirmed.map((col) => col.key));
    let resolvedColumns: BaseImportColumn[];
    try {
      resolvedColumns = resolveBaseImportSelection(confirmed);
    } catch (error) {
      if (error instanceof BaseImportSelectionError) {
        const key = error.code === "unsupported-formula-type"
          ? "errors.baseImportUnsupportedFormulaType"
          : error.code === "virtual-property"
            ? "errors.baseImportVirtualProperty"
            : "errors.baseImportDuplicateProperty";
        new Notice(t(key, { property: error.property, type: error.propertyType || "" }));
      } else {
        new Notice(error instanceof Error ? error.message : String(error));
      }
      return;
    }
    config.schema.columns = config.schema.columns.filter((col) => col.key === "file.name" || selectedKeys.has(col.key));
    for (const view of config.views) {
      view.schema = config.schema;
      view.columnOrder = view.columnOrder?.filter((key) => key === "file.name" || selectedKeys.has(key));
      view.hiddenColumns = view.hiddenColumns?.filter((key) => key.startsWith("file.") || selectedKeys.has(key));
      view.summaryRules = view.summaryRules?.filter((rule) => rule.field.startsWith("file.") || selectedKeys.has(rule.field));
      if (view.columnWidths) view.columnWidths = Object.fromEntries(Object.entries(view.columnWidths).filter(([key]) => key === "file.name" || selectedKeys.has(key)));
      view.sortRules = view.sortRules?.filter((rule) => rule.field.startsWith("file.") || selectedKeys.has(rule.field));
      if (view.sortColumn && !view.sortColumn.startsWith("file.") && !selectedKeys.has(view.sortColumn)) {
        view.sortColumn = undefined;
        view.sortDirection = undefined;
      }
      if (view.groupByField && !view.groupByField.startsWith("file.") && !selectedKeys.has(view.groupByField)) {
        view.groupByField = undefined;
        view.groupOrders = undefined;
      }
      if (view.galleryImageField && !view.galleryImageField.startsWith("file.") && !selectedKeys.has(view.galleryImageField)) view.galleryImageField = undefined;
    }
    // Apply user-confirmed types back to schema and populate options if needed
    const STATUS_COLORS = ["gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink"] as const;
    for (const [index, original] of confirmed.entries()) {
      const col = resolvedColumns[index];
      const schemaCol = config.schema.columns.find((c) => c.key === original.key);
      if (!schemaCol) continue;
      const originalType = schemaCol.type;
      schemaCol.label = col.label || col.key;
      if (schemaCol.type === "computed" && col.type === "computed") {
        const computed = config.schema.computedFields?.find((field) => field.key === schemaCol.computedKey);
        if (computed) {
          computed.label = schemaCol.label;
        }
        continue;
      }
      schemaCol.type = col.type;
      schemaCol.key = col.key;
      delete schemaCol.computedKey;
      if (original.key !== col.key) {
        // Remap display references only. Base formula/filter dependencies retain their semantics.
        for (const view of config.views) {
          view.columnOrder = view.columnOrder?.map((key) => key === original.key ? col.key : key);
          view.hiddenColumns = view.hiddenColumns?.map((key) => key === original.key ? col.key : key);
          if (view.columnWidths && original.key in view.columnWidths) {
            view.columnWidths[col.key] = view.columnWidths[original.key]!;
            delete view.columnWidths[original.key];
          }
          view.sortRules?.forEach((rule) => { if (rule.field === original.key) rule.field = col.key; });
          view.summaryRules?.forEach((rule) => { if (rule.field === original.key) rule.field = col.key; });
          if (view.sortColumn === original.key) view.sortColumn = col.key;
          if (view.groupByField === original.key) view.groupByField = col.key;
          if (view.galleryImageField === original.key) view.galleryImageField = col.key;
        }
      }
      // If user changed to an option-based type, collect unique values as options
      if ((col.type === "status" || col.type === "select" || col.type === "multi-select") && originalType !== col.type) {
        const uniqueValues = collectUniqueStringValues(this.app, col.key, config.sourceFolder, config.sourceRules, config.sourceLogic, config.sourceRuleTree);
        if (uniqueValues.length > 0) {
          schemaCol.statusOptions = uniqueValues.map((val: string, i: number) => ({
            value: val,
            color: STATUS_COLORS[i % STATUS_COLORS.length],
          }));
        } else if (col.type === "status") {
          schemaCol.statusOptions = this.getDefaultStatusOptions();
          schemaCol.statusPresetId = this.getDefaultStatusPresetId();
        }
      }
    }

    this.assignColumnWidthsFromData(config);
    const uniqueName = this.getUniqueDatabaseName(file.basename);
    config.name = uniqueName;
    if (!await this.confirmNewDatabasePropertyTypeConflicts(config)) return;
    // A Base defines columns and views, but has no Note Database toolbar width.
    for (const view of config.views) applyNewViewDisplayWidth(view, this.settings.newViewDefaults);
    const created = await this.dataSource.createViewDefFile(
      this.settings.databaseFolder || DEFAULT_SETTINGS.databaseFolder,
      uniqueName,
      config
    );
    new Notice(t("notice.generatedFromBase", { path: created.path }));
    this.dataSource.openNote(created);
  }

  private async convertBaseFromCommand(): Promise<void> {
    const baseFiles = this.app.vault.getFiles()
      .filter((file) => file.extension === "base")
      .sort((a, b) => a.path.localeCompare(b.path));
    if (baseFiles.length === 0) {
      new Notice(t("notice.noBaseFilesFound"));
      return;
    }

    new BaseFileSuggestModal(this.app, baseFiles, (file) => {
      void this.convertBaseToDatabase(file);
    }).open();
  }

  private getUniqueDatabaseName(baseName: string, excludeNames?: Set<string>): string {
    const existing = new Set<string>();
    if (excludeNames) for (const n of excludeNames) existing.add(n);
    for (const entry of this.dataSource.getViewDefFiles()) existing.add(entry.config.name);
    if (!existing.has(baseName)) return baseName;
    let i = 1;
    while (existing.has(`${baseName} ${i}`)) i++;
    return `${baseName} ${i}`;
  }

  async confirmNewDatabasePropertyTypeConflicts(config: DatabaseConfig): Promise<boolean> {
    const existingEntries: MutablePropertyTypeConflictEntry[] = this.dataSource.getViewDefFiles().map((entry) => ({
      config: entry.config,
      sourcePath: entry.file.path,
    }));
    const result = await confirmNewDatabasePropertyTypeConflicts(this.app, existingEntries, { config }, {
      getDefaultStatusOptions: () => this.getDefaultStatusOptions(),
      getDefaultStatusPresetId: () => this.getDefaultStatusPresetId(),
    });
    if (!result) return false;
    for (const entry of result.changedEntries) {
      if (!entry.sourcePath) continue;
      const file = this.app.vault.getAbstractFileByPath(entry.sourcePath);
      if (!(file instanceof TFile)) continue;
      await this.dataSource.updateViewDefFile(file, entry.config, {
        dbId: entry.config.id,
        dbPath: entry.sourcePath,
        sourceInstanceId: this.instanceId,
      });
    }
    return true;
  }

  async prepareNewDatabasePropertyTypeConflicts(config: DatabaseConfig) {
    const existingEntries: MutablePropertyTypeConflictEntry[] = this.dataSource.getViewDefFiles().map((entry) => ({
      config: entry.config,
      sourcePath: entry.file.path,
    }));
    return prepareNewDatabasePropertyTypeConflictsForCreate(
      this.app, this.dataSource, existingEntries, { config }, this.instanceId,
      {
        getDefaultStatusOptions: () => this.getDefaultStatusOptions(),
        getDefaultStatusPresetId: () => this.getDefaultStatusPresetId(),
      },
    );
  }

  async exportCurrentViewAsCsvMarkdownZip(): Promise<void> {
    const view = this.getActiveDatabaseView();
    if (!view) {
      new Notice(t("notice.openDashboardToExportCsvMarkdown"));
      return;
    }
    await view.exportCurrentViewAsCsvMarkdownZip();
  }

  async importCsvMarkdownFiles(): Promise<void> {
    const result = await new CsvMarkdownImportModal(this.app, this.settings.databaseFolder || DEFAULT_SETTINGS.databaseFolder).openAndWait();
    if (!result) return;
    const metadata = result.metadataFile ? await this.readCsvMarkdownMetadata(result.metadataFile) : null;
    await this.importFromCsvs(result, metadata);
  }

  private async importFromCsvs(
    result: CsvMarkdownImportResult,
    metadata: CsvMarkdownMetadata | null
  ): Promise<void> {
    // Parse all CSV files
    const parsedCsvs: { file: File; table: string[][] }[] = [];
    for (const csvFile of result.csvFiles) {
      const csvText = await csvFile.text();
      const table = this.parseCsv(csvText);
      if (table.length < 1 || table[0].length === 0) {
        new Notice(t("notice.csvMarkdownImportInvalidCsv"));
        return;
      }
      parsedCsvs.push({ file: csvFile, table });
    }
    // Primary CSV (first file) provides the data rows
    const primary = parsedCsvs[0];
    const headers = primary.table[0].map((header) => header.trim());
    const rows = primary.table.slice(1).filter((row) => row.some((cell) => cell.trim().length > 0));
    const titleIndex = this.findCsvMarkdownTitleIndex(headers);
    const skipLabels = new Set(["path"]);
    const dataHeaders = headers
      .map((label, index) => ({ label: label || `Property ${index + 1}`, index }))
      .filter((item) => item.index !== titleIndex &&
        !skipLabels.has(item.label.trim().toLowerCase()) &&
        !this.shouldSkipCsvMarkdownDataHeader(item.label));
    const columnKeys = new Map<number, string>();
    const seenKeys = new Set(["file.name"]);
    const metadataColumns = metadata?.database?.schema?.columns || [];
    for (const item of dataHeaders) {
      const metadataColumn = metadataColumns.find((col) => col.key !== "file.name" && (col.label === item.label || col.key === item.label));
      const key = metadataColumn?.key || this.getUniqueImportKey(this.normalizeImportKey(item.label), seenKeys);
      seenKeys.add(key);
      columnKeys.set(item.index, key);
    }

    // Merge columns from all CSVs (additional CSVs may have different visible columns)
    const allColumnLabels = new Map<string, string>(); // key -> label
    for (const item of dataHeaders) {
      allColumnLabels.set(columnKeys.get(item.index)!, item.label);
    }
    for (let i = 1; i < parsedCsvs.length; i++) {
      const csvHeaders = parsedCsvs[i].table[0].map((h) => h.trim());
      const csvTitleIdx = this.findCsvMarkdownTitleIndex(csvHeaders);
      for (let j = 0; j < csvHeaders.length; j++) {
        if (j === csvTitleIdx) continue;
        const label = csvHeaders[j] || `Property ${j + 1}`;
        if (this.shouldSkipCsvMarkdownDataHeader(label)) continue;
        if (!label) continue;
        const normalizedKey = this.normalizeImportKey(label);
        const existingKey = [...allColumnLabels.keys()].find(
          (k) => k === normalizedKey || allColumnLabels.get(k) === label
        );
        if (!existingKey) {
          const key = this.getUniqueImportKey(normalizedKey, seenKeys);
          seenKeys.add(key);
          allColumnLabels.set(key, label);
        }
      }
    }

    const markdownByTitle = await this.readMarkdownFilesByTitle(result.markdownFiles);
    const folder = normalizePath(result.targetFolder || result.databaseName || "CSV Markdown import");
    await this.ensureVaultFolder(folder);

    const columns: ColumnDef[] = metadata?.database?.schema?.columns?.length
      ? JSON.parse(JSON.stringify(metadata.database.schema.columns)) as ColumnDef[]
      : [{ key: "file.name", label: t("defaults.nameColumn"), type: "text" }];
    for (const [key, label] of allColumnLabels) {
      if (columns.some((candidate) => candidate.key === key)) continue;
      const values = rows.map((row) => {
        const idx = dataHeaders.find((h) => columnKeys.get(h.index) === key)?.index;
        return idx != null ? (row[idx] || "").trim() : "";
      }).filter((value) => value.trim().length > 0);
      const type = this.inferCsvMarkdownColumnType(values);
      const col: ColumnDef = { key, label, type };
      if (type === "select" || type === "multi-select" || type === "status") {
        col.statusOptions = createOptionsFromValues(type === "multi-select"
          ? values.flatMap((value) => this.splitMultiValue(value, key))
          : values);
      }
      columns.push(col);
    }

    // Show type confirmation dialog when no metadata is provided
    if (!metadata) {
      const inferColumns: BaseImportColumn[] = columns
        .filter((col) => col.key !== "file.name")
        .map((col) => {
          const values = rows.map((row) => {
            const idx = dataHeaders.find((h) => columnKeys.get(h.index) === col.key)?.index;
            return idx != null ? (row[idx] || "").trim() : "";
          }).filter(Boolean);
          return { ...col, fileCount: values.length };
        });
      const confirmed = await new BaseImportConfirmModal(this.app, inferColumns).openAndWait();
      if (!confirmed) return;
      // Apply confirmed types back to columns and regenerate options
      for (const confirmedCol of confirmed) {
        const col = columns.find((c) => c.key === confirmedCol.key);
        if (!col) continue;
        const typeChanged = col.type !== confirmedCol.type;
        col.label = confirmedCol.label || col.key;
        col.type = confirmedCol.type;
        if (typeChanged && (col.type === "select" || col.type === "multi-select" || col.type === "status")) {
          const values = rows.map((row) => {
            const idx = dataHeaders.find((h) => columnKeys.get(h.index) === col.key)?.index;
            return idx != null ? (row[idx] || "").trim() : "";
          }).filter(Boolean);
          col.statusOptions = createOptionsFromValues(col.type === "multi-select"
            ? values.flatMap((value) => this.splitMultiValue(value, col.key))
            : values);
        }
      }
    }
    if (!columns.some((col) => col.key === "file.name")) {
      columns.unshift({ key: "file.name", label: t("defaults.nameColumn"), type: "text" });
    }
    const schema = {
      columns,
      computedFields: metadata?.database?.schema?.computedFields
        ? JSON.parse(JSON.stringify(metadata.database.schema.computedFields)) as ComputedFieldDef[]
        : [],
    };
    const dbName = this.getUniqueDatabaseName(result.databaseName || result.csvFiles[0].name.replace(/\.csv$/i, ""));

    // Build views: one for each CSV file
    const views: ViewConfig[] = [];
    for (let i = 0; i < parsedCsvs.length; i++) {
      const csvFile = parsedCsvs[i].file;
      const csvHeaders = parsedCsvs[i].table[0].map((h) => h.trim());
      const csvTitleIdx = this.findCsvMarkdownTitleIndex(csvHeaders);
      const viewColumnOrder: string[] = ["file.name"];
      for (let j = 0; j < csvHeaders.length; j++) {
        if (j === csvTitleIdx) continue;
        const label = csvHeaders[j] || `Property ${j + 1}`;
        if (this.shouldSkipCsvMarkdownDataHeader(label)) continue;
        const normalizedKey = this.normalizeImportKey(label);
        const matchingCol = columns.find(
          (c) => c.key === normalizedKey || c.label === label
        );
        if (matchingCol) viewColumnOrder.push(matchingCol.key);
      }
      const viewName = csvFile.name.replace(/\.csv$/i, "").trim()
        || `${t("common.tableView")} ${i + 1}`;
      views.push({
        id: generateId(),
        name: viewName,
        viewType: "table",
        sourceFolder: "",
        schema,
        columnOrder: viewColumnOrder,
      });
    }

    const config: DatabaseConfig = metadata?.database
      ? this.createImportedDatabaseConfig(metadata.database, dbName, folder, schema)
      : {
        id: generateId(),
        name: dbName,
        sourceFolder: folder,
        newRecordFolder: folder,
        schema,
        views: views.length > 0 ? views : [{
          id: generateId(),
          name: t("common.tableView"),
          viewType: "table",
          sourceFolder: "",
          schema,
          columnOrder: columns.map((col) => col.key),
        }],
      };
    if (!await this.confirmNewDatabasePropertyTypeConflicts(config)) return;
    // Plain CSV creates fresh views with no settings to preserve. An exported
    // database, in contrast, is restored with its own recorded configuration.
    if (!metadata?.database) applyNewDatabaseDefaults(config, this.settings.newViewDefaults);

    const colByKey = new Map(columns.map((col) => [col.key, col]));
    let imported = 0;
    for (const row of rows) {
      const title = (row[titleIndex] || "").trim() || t("defaults.untitledNote");
      const page = markdownByTitle.get(this.normalizeCsvMarkdownTitle(title));
      const frontmatter: Record<string, unknown> = { ...(page?.frontmatter || {}) };
      delete frontmatter["db_view"];
      delete frontmatter["database"];
      for (const item of dataHeaders) {
        const key = columnKeys.get(item.index)!;
        const col = colByKey.get(key);
        if (col?.type === "computed") continue;
        const raw = row[item.index] || "";
        const value = this.parseCsvMarkdownCellValue(raw, col?.type || "text", key);
        if (value == null || value === "" || (Array.isArray(value) && value.length === 0)) continue;
        if (key === "file.tags") {
          frontmatter["tags"] = toValidObsidianTagValues(value);
          continue;
        }
        if (isFileFieldKey(key)) continue;
        frontmatter[key] = value;
      }
      const body = page?.body || "";
      const path = this.getAvailableVaultPath(folder, `${this.sanitizeFilename(title)}.md`);
      const yaml = stringifyYaml(frontmatter).trim();
      const content = yaml ? `---\n${yaml}\n---\n\n${body}` : body;
      await this.app.vault.create(path, content || `# ${title}\n`);
      imported++;
    }
    const file = await this.dataSource.createViewDefFile(this.settings.databaseFolder || DEFAULT_SETTINGS.databaseFolder, dbName, config);
    new Notice(t("notice.csvMarkdownImportComplete", { count: imported, path: file.path }));
    this.dataSource.openNote(file);
    await this.saveSettings();
  }

  private parseCsv(text: string): string[][] {
    const rows: string[][] = [];
    let row: string[] = [];
    let cell = "";
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quoted) {
        if (ch === '"' && text[i + 1] === '"') {
          cell += '"';
          i++;
        } else if (ch === '"') {
          quoted = false;
        } else {
          cell += ch;
        }
        continue;
      }
      if (ch === '"') {
        quoted = true;
      } else if (ch === ",") {
        row.push(cell);
        cell = "";
      } else if (ch === "\n") {
        row.push(cell);
        rows.push(row);
        row = [];
        cell = "";
      } else if (ch !== "\r") {
        cell += ch;
      }
    }
    row.push(cell);
    if (row.length > 1 || row[0]) rows.push(row);
    return rows;
  }

  private findCsvMarkdownTitleIndex(headers: string[]): number {
    const candidates = ["name", "title", "名称", "标题", "標題", "名稱"];
    const index = headers.findIndex((header) => candidates.includes(header.trim().toLowerCase()));
    return index >= 0 ? index : 0;
  }

  private async readMarkdownFilesByTitle(files: File[]): Promise<Map<string, ImportedMarkdownPage>> {
    const result = new Map<string, ImportedMarkdownPage>();
    for (const file of files) {
      const text = await file.text();
      const title = this.normalizeCsvMarkdownTitle(file.name.replace(/\.(md|markdown)$/i, "").replace(/\s+[a-f0-9]{16,32}$/i, ""));
      result.set(title, this.parseMarkdownPage(text));
    }
    return result;
  }

  private normalizeCsvMarkdownTitle(value: string): string {
    return String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
  }

  private parseMarkdownPage(text: string): ImportedMarkdownPage {
    const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n)?/);
    if (!match) return { frontmatter: {}, body: text };
    try {
      const frontmatter: unknown = parseYaml(match[1]);
      return {
        frontmatter: frontmatter && typeof frontmatter === "object" && !Array.isArray(frontmatter)
          ? frontmatter as Record<string, unknown>
          : {},
        body: text.slice(match[0].length),
      };
    } catch {
      return { frontmatter: {}, body: text.slice(match[0].length) };
    }
  }

  private async readCsvMarkdownMetadata(file: File): Promise<CsvMarkdownMetadata | null> {
    try {
      const parsed = JSON.parse(await file.text()) as CsvMarkdownMetadata;
      if (parsed?.format !== "note-database-csv-markdown" || !parsed.database) return null;
      return parsed;
    } catch {
      new Notice(t("notice.csvMarkdownImportInvalidMetadata"));
      return null;
    }
  }

  private createImportedDatabaseConfig(
    source: DatabaseConfig,
    name: string,
    folder: string,
    schema: DatabaseConfig["schema"]
  ): DatabaseConfig {
    const config = JSON.parse(JSON.stringify(source)) as DatabaseConfig;
    config.id = generateId();
    config.name = name;
    config.sourceFolder = folder;
    config.newRecordFolder = folder;
    config.sourceRules = undefined;
    config.sourceLogic = undefined;
    config.sourceRuleTree = undefined;
    config.schema = schema;
    config.views = (config.views || []).map((view) => {
      const cloned = JSON.parse(JSON.stringify(view)) as ViewConfig;
      cloned.id = generateId();
      cloned.sourceFolder = "";
      cloned.newRecordFolder = undefined;
      cloned.sourceRules = undefined;
      cloned.sourceLogic = undefined;
      cloned.sourceRuleTree = undefined;
      cloned.schema = schema;
      cloned.filters = copyPersistedFilters(cloned.filters);
      cloned.viewStates = copyPersistedViewStates(cloned.viewStates, "legacy");
      cloned.manualOrder = undefined;
      cloned.boardCardOrders = undefined;
      return cloned;
    });
    if (config.views.length === 0) {
      config.views.push({
        id: generateId(),
        name: t("common.tableView"),
        viewType: "table",
        sourceFolder: "",
        schema,
        columnOrder: schema.columns.map((col) => col.key),
      });
    }
    return config;
  }

  private normalizeImportKey(label: string): string {
    const key = label.trim()
      .replace(/[\\/#^[\]:|?*"<>{},]/g, "")
      .replace(/[\s-]+/g, "_")
      .replace(/^_+|_+$/g, "");
    return key || `property_${Date.now().toString(36)}`;
  }

  private shouldSkipCsvMarkdownDataHeader(label: string): boolean {
    const key = this.normalizeImportKey(label);
    return key === "file.name" || isReadonlyFileField(key);
  }

  private getUniqueImportKey(base: string, seen: Set<string>): string {
    let key = base || "property";
    let index = 2;
    while (seen.has(key)) {
      key = `${base}_${index}`;
      index++;
    }
    seen.add(key);
    return key;
  }

  private inferCsvMarkdownColumnType(values: string[]): ColumnDef["type"] {
    const cleaned = values.map((value) => value.trim()).filter(Boolean);
    if (cleaned.length === 0) return "text";
    const lower = cleaned.map((value) => value.toLowerCase());
    if (lower.every((value) => ["true", "false", "yes", "no", "checked", "unchecked"].includes(value))) return "checkbox";
    if (cleaned.every((value) => Number.isFinite(Number(value.replace(/[$,¥￥€£\s]/g, ""))))) return "number";
    if (cleaned.every((value) => Number.isFinite(Date.parse(value))) && cleaned.some((value) => /\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(value))) {
      return cleaned.some((value) => hasDateTimeValue(value)) ? "datetime" : "date";
    }
    if (cleaned.some((value) => value.includes(","))) return "multi-select";
    const unique = new Set(cleaned);
    if (unique.size <= Math.min(12, Math.max(3, Math.ceil(cleaned.length / 2)))) return "select";
    return "text";
  }

  private parseCsvMarkdownCellValue(raw: string, type: ColumnDef["type"], key = ""): unknown {
    const text = raw.trim();
    if (!text) return "";
    if (type === "number" || type === "currency") {
      const n = Number(text.replace(/[$,¥￥€£\s]/g, ""));
      return Number.isFinite(n) ? n : text;
    }
    if (type === "date") {
      const parts = parseDateTimeParts(text);
      return parts ? parts.dateKey : text;
    }
    if (type === "datetime") {
      const parts = parseDateTimeParts(text);
      if (parts) return `${parts.dateKey}T${parts.time || "00:00"}`;
      return text;
    }
    if (type === "checkbox") {
      return ["true", "yes", "checked", "1", "✓"].includes(text.toLowerCase());
    }
    if (type === "multi-select") return this.splitMultiValue(text, key);
    return text;
  }

  private splitMultiValue(value: string, key = ""): string[] {
    return isObsidianTagsKey(key)
      ? toMultiSelectValuesForKey(key, value)
      : value.split(",").map((item) => item.trim()).filter(Boolean);
  }

  private async ensureVaultFolder(folderPath: string): Promise<void> {
    const parts = normalizePath(folderPath || "").split("/").filter(Boolean);
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(current)) {
        await this.app.vault.createFolder(current);
      }
    }
  }

  private getAvailableVaultPath(folder: string, filename: string): string {
    const safeFolder = normalizePath(folder || "");
    const safeName = this.sanitizeFilename(filename.replace(/\.md$/i, "")) + ".md";
    const dot = safeName.lastIndexOf(".");
    const base = dot >= 0 ? safeName.slice(0, dot) : safeName;
    const ext = dot >= 0 ? safeName.slice(dot) : "";
    let candidate = normalizePath(safeFolder ? `${safeFolder}/${safeName}` : safeName);
    let index = 1;
    while (this.app.vault.getAbstractFileByPath(candidate)) {
      candidate = normalizePath(safeFolder ? `${safeFolder}/${base} ${index}${ext}` : `${base} ${index}${ext}`);
      index++;
    }
    return candidate;
  }

  private sanitizeFilename(value: string): string {
    return String(value || "Untitled").replace(/[\\/:"*?<>|#^[\]]/g, "-").trim() || "Untitled";
  }

  private createFallbackDatabase(): DatabaseConfig {
    const schema = { columns: [{ key: "file.name", label: t("defaults.nameColumn"), type: "text" } as ColumnDef], computedFields: [] as ComputedFieldDef[] };
    return {
      id: generateId(),
      name: t("common.database"),
      sourceFolder: "",
      schema,
      views: [{
        id: generateId(),
        name: t("common.tableView"),
        viewType: "table",
        sourceFolder: "",
        schema,
      }],
    };
  }

  private createDefaultView(db: DatabaseConfig): ViewConfig {
    return {
      id: generateId(),
      name: t("common.tableView"),
      viewType: "table",
      sourceFolder: "",
      schema: db.schema,
    };
  }

  private createConfigFromBase(file: TFile, source: string): { config: DatabaseConfig; inferredColumns: BaseImportColumn[]; mapViewDowngraded: boolean } {
    const parsed = this.parseBaseFile(source);
    if (parsed.unsupportedFilters) {
      throw new Error(t("errors.unsupportedBaseFilters"));
    }
    const baseThisFilePath = file.path;
    const sourceFolder = parsed.sourceFolder;
    const sourceRules = parsed.sourceRules;
    const sourceRuleTree = parsed.sourceRuleTree;
    const createFolder = this.getBaseCreateFolder(sourceFolder, sourceRules, sourceRuleTree);
    const baseComputedFields: ComputedFieldDef[] = Object.entries(parsed.formulas).map(([key, expression]) => ({
      key,
      label: this.getBasePropertyDisplayName(parsed.properties, `formula.${key}`, key).trim() || key,
      expression,
      type: "text",
      expressionSyntax: "base" as const,
    }));

    // Collect all columns from all views. file.* fields listed in BASE_FILE_FIELD_KEYS
    // (file.name, file.basename, file.tags, file.links, ...) become supported schema
    // columns; any other file.* field is dropped as unsupported — it is neither a column
    // nor usable in sort/group rules (isBaseViewRuleField only accepts schema columns or
    // BASE_FILE_FIELD_KEYS).
    const allColumnKeys = new Map<string, string>();
    for (const bv of parsed.views) {
      for (const raw of this.getBaseViewOrderKeys(bv)) {
        const key = this.cleanBaseKey(raw);
        if (!this.shouldImportBaseColumn(key)) continue;
        const label = this.getBasePropertyDisplayName(parsed.properties, raw, key === "file.name" ? t("defaults.nameColumn") : key);
        if (!allColumnKeys.has(key)) allColumnKeys.set(key, label);
      }
      if (bv.image) {
        const key = this.cleanBaseKey(bv.image);
        if (key && this.shouldImportBaseColumn(key) && !allColumnKeys.has(key)) {
          allColumnKeys.set(key, this.getBasePropertyDisplayName(parsed.properties, bv.image, key));
        }
      }
      for (const raw of Object.keys(bv.summaries || {})) {
        const key = this.cleanBaseKey(raw);
        if (key && this.shouldImportBaseColumn(key) && !allColumnKeys.has(key)) {
          allColumnKeys.set(key, this.getBasePropertyDisplayName(parsed.properties, raw, key));
        }
      }
    }
    for (const computed of baseComputedFields) {
      const key = `formula.${computed.key}`;
      if (!allColumnKeys.has(key)) allColumnKeys.set(key, computed.label);
    }
    // Ensure file.name exists
    if (!allColumnKeys.has("file.name")) allColumnKeys.set("file.name", t("defaults.nameColumn"));

    // Scan source folder for additional frontmatter properties and collect value samples
    const sampleValues = new Map<string, unknown[]>();
    const fileCounts = new Map<string, number>();
    collectFileFrontmatterKeys(this.app, sourceFolder, parsed.sourceRules, allColumnKeys, sampleValues, fileCounts, parsed.sourceLogic, sourceRuleTree, baseComputedFields, [], file);
    for (const [key, label] of Array.from(allColumnKeys.entries())) {
      allColumnKeys.set(key, this.getBasePropertyDisplayName(parsed.properties, key, label));
    }
    const preliminaryColumns: ColumnDef[] = Array.from(allColumnKeys.keys()).map((key) => (
      key.startsWith("formula.")
        ? { key, label: allColumnKeys.get(key) || key, type: "computed", computedKey: key.slice("formula.".length) }
        : { key, label: allColumnKeys.get(key) || key, type: isFileFieldKey(key) ? getFileFieldFixedType(key) : inferColumnType(key, sampleValues.get(key) || []) }
    ));
    const computedSamples = collectComputedFieldSamples(
      this.app,
      sourceFolder,
      parsed.sourceRules,
      parsed.sourceLogic,
      sourceRuleTree,
      baseComputedFields,
      preliminaryColumns,
      10,
      file
    );
    for (const computed of baseComputedFields) {
      const inferred = inferColumnType(computed.key, computedSamples.get(computed.key) || []);
      if (inferred === "number" || inferred === "date" || inferred === "checkbox") computed.type = inferred;
    }

    const STATUS_COLORS = ["gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink"] as const;
    const inferredColumns: BaseImportColumn[] = [];
    const schema = {
      columns: Array.from(allColumnKeys.entries()).map(([key, label]) => {
        if (key.startsWith("formula.")) {
          const computedKey = key.slice("formula.".length);
          const computed = baseComputedFields.find((field) => field.key === computedKey);
          const col: ColumnDef = { key, label: computed?.label || label || computedKey, type: "computed", computedKey };
          if (computed) inferredColumns.push({ ...col, fileCount: 0 });
          return col;
        }
        const type = isFileFieldKey(key) ? getFileFieldFixedType(key) : inferColumnType(key, sampleValues.get(key) || []);
        const col: ColumnDef & { fileCount?: number } = { key, label, type };
        // For tags field, pre-populate options from vault tags
        if (!isFileFieldKey(key) && isObsidianTagsKey(key) && type === "multi-select") {
          const vaultTags = getVaultTags(this.app, sourceFolder, parsed.sourceRules, parsed.sourceLogic, sourceRuleTree, baseComputedFields, [], file);
          if (vaultTags.length > 0) {
            col.statusOptions = vaultTags.map((tag: string, i: number) => ({
              value: tag,
              color: STATUS_COLORS[i % STATUS_COLORS.length],
            }));
          }
        }
        // For other multi-select fields inferred from list data, collect unique values as options
        if (!isFileFieldKey(key) && type === "multi-select" && !isObsidianTagsKey(key)) {
          const uniqueValues = collectUniqueListValues(this.app, key, sourceFolder, parsed.sourceRules, parsed.sourceLogic, sourceRuleTree, baseComputedFields, [], file);
          if (uniqueValues.length > 0) {
            col.statusOptions = uniqueValues.map((val: string, i: number) => ({
              value: val,
              color: STATUS_COLORS[i % STATUS_COLORS.length],
            }));
          }
        }
        if (key !== "file.name") inferredColumns.push({ ...col, fileCount: fileCounts.get(key) || 0 });
        return col;
      }),
      computedFields: baseComputedFields,
    };

    // Build views from parsed .base data
    const views: ViewConfig[] = parsed.views
      .filter((bv) => bv.type === "table" || bv.type === "cards" || bv.type === "list" || bv.type === "map")
      .map((bv) => {
      const viewType = bv.type === "cards" ? "gallery" : bv.type === "list" ? "list" : "table";
      const galleryImageField = bv.image ? this.cleanBaseKey(bv.image) : undefined;
      const schemaColumnKeys = new Set(schema.columns.map(c => c.key));
      const importedGalleryImageField = galleryImageField && schemaColumnKeys.has(galleryImageField) ? galleryImageField : undefined;
      const baseOrderKeys = this.getBaseViewOrderKeys(bv);
      const viewColumnKeys = new Set(baseOrderKeys.map(k => this.cleanBaseKey(k)).filter(key => schemaColumnKeys.has(key)));
      if (importedGalleryImageField) viewColumnKeys.add(importedGalleryImageField);
      const hiddenColumns = schema.columns
        .filter(c => !viewColumnKeys.has(c.key))
        .map(c => c.key);

      // Map columnSize keys to our schema columns
      const columnOrder = baseOrderKeys.map(k => this.cleanBaseKey(k)).filter(key => schemaColumnKeys.has(key));

      // Extract sort rules
      const sortRules: SortRule[] = (bv.sort || [])
        .map((s) => ({
          field: this.cleanBaseKey(s.property),
          direction: (s.direction || "ASC").toLowerCase() === "desc" ? "desc" as const : "asc" as const,
        }))
        .filter((rule: SortRule) => this.isBaseViewRuleField(rule.field, schemaColumnKeys));

      // Primary sort column/direction (first sort rule)
      const primarySort = sortRules[0];
      const groupByField = bv.groupBy ? this.cleanBaseKey(bv.groupBy.property) : undefined;
      const importedGroupByField = groupByField && this.isBaseViewRuleField(groupByField, schemaColumnKeys) ? groupByField : undefined;
      const groupOrders = importedGroupByField
        ? this.getBaseGroupOrders(bv, importedGroupByField, sourceFolder, sourceRules, parsed.sourceLogic, combineSourceRuleTrees(sourceRuleTree, bv.sourceRuleTree), baseComputedFields, schema.columns, file)
        : undefined;

      const columnWidths = this.getBaseViewColumnWidths(bv.columnSize, schemaColumnKeys);

      const view: ViewConfig = {
        id: generateId(),
        name: bv.name || (viewType === "gallery" ? t("common.galleryView") : viewType === "list" ? t("common.listView") : t("common.tableView")),
        viewType,
        sourceFolder,
        // A view carries only its OWN source rules; global rules live on the db level and are
        // inherited at query time. Copying them here made parseViewConfig flag every view as
        // having view-level rules after a save/reload cycle.
        sourceRules: bv.sourceRules && bv.sourceRules.length > 0 ? bv.sourceRules : undefined,
        sourceLogic: bv.sourceLogic,
        sourceRuleTree: bv.sourceRuleTree,
        // Auto-expand the per-view source-rules editor when the view brings its own rules
        // (tree or legacy flat), so the runtime-active view-level filter is visible/editable.
        viewSourceRulesEnabled: bv.sourceRuleTree || (bv.sourceRules && bv.sourceRules.length > 0) ? true : undefined,
        newRecordFolder: createFolder,
        schema,
        columnOrder,
        columnWidths,
        hiddenColumns: hiddenColumns.length > 0 ? hiddenColumns : undefined,
        sortRules: sortRules.length > 0 ? sortRules : undefined,
        sortColumn: primarySort?.field,
        sortDirection: primarySort?.direction,
        groupByField: importedGroupByField,
        groupOrders,
        resultLimit: bv.limit,
        summaryRules: this.normalizeBaseSummaryRules(bv.summaries, schemaColumnKeys),
      };

      if (viewType === "gallery") {
        view.galleryImageField = importedGalleryImageField;
        view.galleryImageAspectRatio = typeof bv.imageAspectRatio === "number" ? bv.imageAspectRatio : undefined;
        view.galleryCardSize = typeof bv.cardSize === "number" ? bv.cardSize : undefined;
        view.galleryImageFit = bv.imageFit === "contain" ? "contain" : bv.imageFit === "cover" ? "cover" : undefined;
      }

      return view;
    });

    if (views.length === 0) {
      views.push({
        id: generateId(),
        name: t("common.tableView"),
        viewType: "table",
        sourceFolder,
        newRecordFolder: createFolder,
        schema,
        columnOrder: schema.columns.map(c => c.key),
      });
    }

    const config: DatabaseConfig = {
      id: generateId(),
      name: file.basename,
      sourceFolder,
      sourceRules: sourceRules.length > 0 ? sourceRules : undefined,
      sourceLogic: parsed.sourceLogic,
      sourceRuleTree,
      baseThisFilePath,
      newRecordFolder: createFolder,
      computedSyncMode: "display-only",
      summaryFormulas: Object.keys(parsed.summaries).length > 0 ? parsed.summaries : undefined,
      schema,
      views,
    };
    return { config, inferredColumns, mapViewDowngraded: parsed.mapViewCount > 0 };
  }

  private getBaseGroupOrders(
    view: { groupBy?: { direction?: string }; [key: string]: unknown },
    field: string,
    sourceFolder: string,
    sourceRules: NonNullable<ViewConfig["sourceRules"]>,
    sourceLogic: "and" | "or",
    sourceRuleTree: SourceRuleNode | undefined,
    computedFields: DatabaseConfig["schema"]["computedFields"],
    columns: ColumnDef[],
    baseThisFile?: TFile
  ): Record<string, string[]> | undefined {
    const direction = String(view.groupBy?.direction || "ASC").toLowerCase() === "desc" ? "desc" : "asc";
    const values = collectUniqueStringValues(
      this.app,
      field,
      sourceFolder,
      sourceRules,
      sourceLogic,
      sourceRuleTree,
      computedFields,
      columns,
      baseThisFile
    );
    if (values.length === 0) return undefined;
    const sorted = [...values].sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));
    return { [field]: direction === "desc" ? sorted.reverse() : sorted };
  }

  private getBaseCreateFolder(
    sourceFolder: string,
    sourceRules: NonNullable<ViewConfig["sourceRules"]>,
    sourceRuleTree?: SourceRuleNode
  ): string {
    const normalizeFolder = (folder: string) => {
      const normalized = normalizePath(folder || "");
      return normalized === "/" ? "" : normalized.replace(/^\/+/, "");
    };
    const normalizedSource = normalizeFolder(sourceFolder);
    const ruledFolders = getRequiredSourceRules(sourceRuleTree || {
      type: "group",
      logic: "and",
      rules: sourceRules,
    })
      .filter((rule) => rule.op === "inFolder" && rule.value)
      .map((rule) => normalizeFolder(String(rule.value)))
      .filter((folder) => !normalizedSource || !folder || folder === normalizedSource || folder.startsWith(`${normalizedSource}/`));
    const mostSpecificFolder = ruledFolders.reduce(
      (current, folder) => folder.length > current.length ? folder : current,
      normalizedSource
    );
    if (mostSpecificFolder || sourceFolder) return normalizePath(mostSpecificFolder || "/");
    return this.settings.databaseFolder || DEFAULT_SETTINGS.databaseFolder;
  }

  /** Parse a .base file into a structured format */
  private parseBaseFile(source: string): {
    sourceFolder: string;
    sourceRules: NonNullable<ViewConfig["sourceRules"]>;
    sourceLogic: "and" | "or";
    sourceRuleTree?: SourceRuleNode;
    unsupportedFilters: boolean;
    views: BaseFileViewData[];
    formulas: Record<string, string>;
    properties: Record<string, unknown>;
    summaries: Record<string, string>;
    mapViewCount: number;
  } {
    const result = {
      sourceFolder: "",
      sourceRules: [] as NonNullable<ViewConfig["sourceRules"]>,
      sourceLogic: "and" as "and" | "or",
      sourceRuleTree: undefined as SourceRuleNode | undefined,
      unsupportedFilters: false,
      views: [] as BaseFileViewData[],
      formulas: {} as Record<string, string>,
      properties: {} as Record<string, unknown>,
      summaries: {} as Record<string, string>,
      mapViewCount: 0,
    };

    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = parseYaml(source) as Record<string, unknown> | null;
    } catch {
      parsed = null;
    }
    if (parsed) {
      result.sourceFolder = safeString(parsed["sourceFolder"]);
      result.formulas = this.getBaseFormulas(parsed["formulas"]);
      result.properties = parsed["properties"] && typeof parsed["properties"] === "object" ? parsed["properties"] as Record<string, unknown> : {};
      result.summaries = this.getBaseStringMap(parsed["summaries"]);
      const filters = this.parseBaseFilters(parsed["filters"]);
      result.sourceRuleTree = filters.sourceRuleTree;
      result.sourceRules = getPositiveSourceRules(filters.sourceRuleTree);
      result.sourceLogic = filters.sourceRuleTree && isSourceRuleGroup(filters.sourceRuleTree) ? filters.sourceRuleTree.logic : "and";
      result.unsupportedFilters = !filters.supported;
      if (Array.isArray(parsed["views"])) {
        result.views = parsed["views"].map((view: unknown) => this.parseBaseYamlView(view)).filter((view): view is BaseFileViewData => !!view);
        result.unsupportedFilters = result.unsupportedFilters || result.views.some((view) => !!view.unsupportedFilters);
      }
    } else {
      const sfMatch = source.match(/sourceFolder\s*:\s*["']?([^"'\n]+)["']?/);
      if (sfMatch) result.sourceFolder = sfMatch[1].trim();
      const filters = this.getBaseGlobalFilters(source);
      result.sourceRuleTree = filters.sourceRuleTree;
      result.sourceRules = getPositiveSourceRules(filters.sourceRuleTree);
      result.sourceLogic = filters.sourceRuleTree && isSourceRuleGroup(filters.sourceRuleTree) ? filters.sourceRuleTree.logic : "and";
      result.unsupportedFilters = !filters.supported;
    }

    if (result.views.length === 0) {
      // Parse the views: section manually (line-by-line) for older or partially invalid files.
      const lines = source.split("\n");
      let inViews = false;
      let viewStartLine = -1;

      for (let i = 0; i < lines.length; i++) {
        if (/^views\s*:\s*$/.test(lines[i].trim())) {
          inViews = true;
          continue;
        }
        if (inViews && /^\s*-\s+type\s*:/.test(lines[i])) {
          if (viewStartLine >= 0) {
            result.views.push(this.parseBaseViewEntry(lines, viewStartLine, i));
          }
          viewStartLine = i;
        }
      }
      if (viewStartLine >= 0) {
        result.views.push(this.parseBaseViewEntry(lines, viewStartLine, lines.length));
      }
    }

    // Fallback: if no views array found, try old flat format
    if (result.views.length === 0) {
      const orderKeys = this.extractListSectionValues(source, "order");
      if (orderKeys.length > 0) {
        result.views.push({
          type: "table",
          name: t("common.tableView"),
          order: orderKeys,
          sort: [],
          columnSize: {},
        });
      }
    }

    result.mapViewCount = result.views.filter((view) => view?.type === "map").length;
    return result;
  }

  private parseBaseYamlView(view: unknown): BaseFileViewData | undefined {
    if (!view || typeof view !== "object") return undefined;
    const source = view as Record<string, unknown>;
    const filters = this.parseBaseFilters(source["filters"]);
    const sourceRuleTree = filters.sourceRuleTree;
    return {
      type: safeString(source["type"], "table"),
      name: source["name"] != null ? safeString(source["name"]) : "",
      order: Array.isArray(source["order"]) ? source["order"].map((item: unknown) => safeString(item)) : [],
      sort: Array.isArray(source["sort"]) ? source["sort"] as Array<{ property: string; direction: string }> : [],
      columnSize: source["columnSize"] && typeof source["columnSize"] === "object" ? source["columnSize"] as Record<string, number> : {},
      groupBy: source["groupBy"] && typeof source["groupBy"] === "object" ? source["groupBy"] as { property: string; direction: string } : undefined,
      image: source["image"] != null ? safeString(source["image"]) : undefined,
      imageAspectRatio: typeof source["imageAspectRatio"] === "number" ? source["imageAspectRatio"] : undefined,
      cardSize: typeof source["cardSize"] === "number" ? source["cardSize"] : undefined,
      imageFit: source["imageFit"] === "cover" || source["imageFit"] === "contain" ? source["imageFit"] : undefined,
      limit: this.parseBaseLimit(source["limit"]),
      summaries: this.getBaseStringMap(source["summaries"]),
      coordinates: source["coordinates"] != null ? safeString(source["coordinates"]) : undefined,
      markerIcon: source["markerIcon"] != null ? safeString(source["markerIcon"]) : undefined,
      markerColor: source["markerColor"] != null ? safeString(source["markerColor"]) : undefined,
      latitude: source["latitude"] != null ? safeString(source["latitude"]) : undefined,
      longitude: source["longitude"] != null ? safeString(source["longitude"]) : undefined,
      lat: source["lat"] != null ? safeString(source["lat"]) : undefined,
      lng: source["lng"] != null ? safeString(source["lng"]) : undefined,
      sourceRuleTree,
      sourceRules: getPositiveSourceRules(sourceRuleTree),
      sourceLogic: sourceRuleTree && isSourceRuleGroup(sourceRuleTree) ? sourceRuleTree.logic : "and",
      unsupportedFilters: !filters.supported,
    };
  }

  /** Parse a single view entry from the views: array */
  private parseBaseViewEntry(lines: string[], start: number, end: number): BaseFileViewData {
    const entryIndent = lines[start].match(/^(\s*)/)?.[1].length || 0;
    const view: BaseFileViewData = { type: "table", name: "", order: [], sort: [], columnSize: {} };
    let section = ""; // "order" | "sort" | "columnSize" | "groupBy" | ""
    let sortEntry: { property: string; direction: string } | null = null;

    for (let i = start; i < end; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed) continue;
      const indent = line.match(/^(\s*)/)?.[1].length || 0;

      // First line: "- type: table"
      if (i === start) {
        const m = trimmed.match(/^-\s*type\s*:\s*(\S+)/);
        if (m) view.type = m[1];
        continue;
      }

      // Stop if we've reached a sibling entry (same or lesser indent)
      if (indent <= entryIndent) break;

      // Section headers
      if (/^order\s*:\s*$/.test(trimmed)) { section = "order"; continue; }
      if (/^sort\s*:\s*$/.test(trimmed)) { section = "sort"; continue; }
      if (/^columnSize\s*:\s*$/.test(trimmed)) { section = "columnSize"; continue; }
      if (/^groupBy\s*:\s*$/.test(trimmed)) { section = "groupBy"; view.groupBy = { property: "", direction: "" }; continue; }

      // Simple key-value at view level
      const nameM = trimmed.match(/^name\s*:\s*(.*)/);
      if (nameM) { view.name = nameM[1].trim(); section = ""; continue; }
      const typeM = trimmed.match(/^type\s*:\s*(.*)/);
      if (typeM) { view.type = typeM[1].trim(); section = ""; continue; }
      const simpleM = trimmed.match(/^([A-Za-z][\w-]*)\s*:\s*(.*)/);
      if (simpleM && indent <= entryIndent + 2) {
        const key = simpleM[1];
        const value = simpleM[2].trim().replace(/^["']|["']$/g, "");
        section = "";
        if (key === "image") view.image = value;
        else if (key === "imageAspectRatio") {
          const ratio = Number(value);
          if (Number.isFinite(ratio)) view.imageAspectRatio = ratio;
        } else if (key === "cardSize") {
          const size = Number(value);
          if (Number.isFinite(size)) view.cardSize = size;
        } else if (key === "imageFit" && (value === "cover" || value === "contain")) {
          view.imageFit = value;
        } else if (key === "limit") {
          view.limit = this.parseBaseLimit(value);
        } else if (key === "coordinates" || key === "markerIcon" || key === "markerColor" || key === "latitude" || key === "longitude" || key === "lat" || key === "lng") {
          view[key] = value;
        }
        continue;
      }

      // List items (order, sort)
      const liM = trimmed.match(/^-\s+(.*)/);
      if (liM) {
        const item = liM[1];
        if (section === "order") {
          view.order.push(item);
        } else if (section === "sort") {
          const kv = item.match(/(\w[\w-]*)\s*:\s*(.*)/);
          if (kv) {
            if (!sortEntry) sortEntry = { property: "", direction: "" };
            if (kv[1] === "property") sortEntry.property = kv[2].trim();
            else if (kv[1] === "direction") sortEntry.direction = kv[2].trim();
            if (sortEntry.direction) {
              view.sort.push(sortEntry);
              sortEntry = null;
            }
          }
        }
        continue;
      }

      // Sort entry continuation (e.g., "direction: DESC" after "- property: status")
      if (section === "sort" && sortEntry) {
        const kv = trimmed.match(/^(\w[\w-]*)\s*:\s*(.*)/);
        if (kv) {
          if (kv[1] === "property") sortEntry.property = kv[2].trim();
          else if (kv[1] === "direction") sortEntry.direction = kv[2].trim();
          if (sortEntry.direction) {
            view.sort.push(sortEntry);
            sortEntry = null;
          }
          continue;
        }
      }

      // Column size entries: "file.name: 280"
      if (section === "columnSize") {
        const csM = trimmed.match(/^(.+?)\s*:\s*(\d+)/);
        if (csM) { view.columnSize[csM[1]] = parseInt(csM[2]); continue; }
      }

      // GroupBy entries: "property: category"
      if (section === "groupBy" && view.groupBy) {
        const gbM = trimmed.match(/^(\w[\w-]*)\s*:\s*(.*)/);
        if (gbM) {
          if (gbM[1] === "property") view.groupBy.property = gbM[2].trim();
          else if (gbM[1] === "direction") view.groupBy.direction = gbM[2].trim();
          continue;
        }
      }
    }

    return view;
  }

  private cleanBaseKey(raw: string): string {
    let key = raw.trim().replace(/^["']|["']$/g, "");
    const bracket = key.match(/^(file\.properties|file|formula|note|properties)\[\s*(["'])([\s\S]+?)\2\s*\]$/);
    if (bracket) {
      const value = bracket[3].trim();
      if (!value) return "";
      if (bracket[1] === "note" || bracket[1] === "properties" || bracket[1] === "file.properties") return value;
      return `${bracket[1]}.${value}`;
    }
    if (key.startsWith("note.")) key = key.slice("note.".length);
    if (key.startsWith("properties.")) key = key.slice("properties.".length);
    if (key.startsWith("file.properties.")) key = key.slice("file.properties.".length);
    if (key === "name") return "file.name";
    // Bases exposes aliases as a built-in list property; map file.aliases to the regular
    // aliases column (it is not a reserved file.* field like file.tags).
    if (key === "file.aliases") return "aliases";
    return key;
  }

  private shouldImportBaseColumn(key: string): boolean {
    return !key.startsWith("file.") || isBaseFileField(key) || key.startsWith("formula.");
  }

  private getBaseViewOrderKeys(view: { order?: string[]; type?: string; [key: string]: unknown }): string[] {
    const keys = [...(Array.isArray(view.order) ? view.order : [])];
    if (view.type === "map") {
      for (const candidate of ["coordinates", "markerIcon", "markerColor", "latitude", "longitude", "lat", "lng"]) {
        const raw = view[candidate];
        if (typeof raw === "string" && raw.trim()) keys.push(raw);
      }
    }
    return Array.from(new Set(keys));
  }

  private parseBaseLimit(value: unknown): number | undefined {
    const limit = typeof value === "number" ? value : Number(value);
    return Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : undefined;
  }

  private getBaseFormulas(value: unknown): Record<string, string> {
    return this.getBaseStringMap(value);
  }

  private getBaseStringMap(value: unknown): Record<string, string> {
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const map: Record<string, string> = {};
    for (const [key, expression] of Object.entries(value as Record<string, unknown>)) {
      if (expression != null && key.trim()) map[key.trim()] = safeString(expression);
    }
    return map;
  }

  private normalizeBaseSummaryRules(value: unknown, schemaColumnKeys: Set<string>): NonNullable<ViewConfig["summaryRules"]> | undefined {
    const rules = this.getBaseStringMap(value);
    const normalized: NonNullable<ViewConfig["summaryRules"]> = [];
    for (const [rawKey, summary] of Object.entries(rules)) {
      const key = this.cleanBaseKey(rawKey);
      if (this.isBaseViewRuleField(key, schemaColumnKeys) && summary.trim()) {
        normalized.push({ field: key, summary: summary.trim() });
      }
    }
    return normalized.length > 0 ? normalized : undefined;
  }

  private isBaseViewRuleField(key: string, schemaColumnKeys: Set<string>): boolean {
    return schemaColumnKeys.has(key) || BASE_FILE_FIELD_KEYS.has(key);
  }

  private getBaseViewColumnWidths(
    columnSize: Record<string, number> | undefined,
    schemaColumnKeys: Set<string>
  ): Record<string, number> | undefined {
    const widths: Record<string, number> = {};
    for (const [rawKey, rawWidth] of Object.entries(columnSize || {})) {
      const key = this.cleanBaseKey(rawKey);
      const width = Number(rawWidth);
      if (!key || !schemaColumnKeys.has(key) || !Number.isFinite(width) || width <= 0) continue;
      widths[key] = Math.max(28, Math.round(width));
    }
    return Object.keys(widths).length > 0 ? widths : undefined;
  }

  private getBasePropertyDisplayName(properties: Record<string, unknown>, rawKey: string, fallback: string): string {
    // properties 段的键形制随 Obsidian 版本不同（note.xxx / properties.xxx / 裸键），
    // 纯函数按各前缀变体依次尝试，见 resolveBasePropertyDisplayName。
    return resolveBasePropertyDisplayName(properties, rawKey, this.cleanBaseKey(rawKey), fallback);
  }

  private getBaseGlobalFilters(source: string): { sourceRuleTree?: SourceRuleNode; supported: boolean } {
    try {
      const parsed = parseYaml(source) as Record<string, unknown> | null;
      const filters = parsed?.["filters"];
      if (!filters) return { supported: true };
      const sourceRuleTree = this.parseBaseSourceRuleNode(filters);
      return { sourceRuleTree, supported: !!sourceRuleTree };
    } catch {
      return { supported: false };
    }
  }

  private parseBaseFilters(filters: unknown): { sourceRuleTree?: SourceRuleNode; supported: boolean } {
    if (!filters) return { supported: true };
    const sourceRuleTree = this.parseBaseSourceRuleNode(filters);
    return { sourceRuleTree, supported: !!sourceRuleTree };
  }

  private parseBaseSourceRuleNode(value: unknown): SourceRuleNode | undefined {
    if (typeof value === "string") return this.parseBaseSourceRuleExpression(value);
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length !== 1) return undefined;
    const [operator, children] = entries[0];
    if (operator === "not") {
      const childItems: unknown = Array.isArray(children)
        ? (children.length === 1 ? children[0] : { or: children })
        : children;
      const rule = this.parseBaseSourceRuleNode(childItems);
      return rule ? { type: "not", rule } : undefined;
    }
    if ((operator !== "and" && operator !== "or") || !Array.isArray(children)) return undefined;
    const rules = children.map((child) => this.parseBaseSourceRuleNode(child));
    if (rules.some((rule) => !rule)) return undefined;
    return { type: "group", logic: operator, rules: rules as SourceRuleNode[] };
  }

  private parseBaseSourceRuleExpression(expression: string): SourceRuleNode | undefined {
    const source = this.stripBaseOuterParens(expression.trim());
    const orParts = this.splitBaseLogicalExpression(source, "||");
    if (orParts) return this.parseBaseLogicalSourceRuleParts(orParts, "or", source);
    const andParts = this.splitBaseLogicalExpression(source, "&&");
    if (andParts) return this.parseBaseLogicalSourceRuleParts(andParts, "and", source);
    if (source.startsWith("!") && !source.startsWith("!=")) {
      const negated = this.stripBaseOuterParens(source.slice(1).trim());
      if (negated) {
        const rule = this.parseBaseSourceRuleExpression(negated);
        if (rule && !("type" in rule) && (rule.op === "empty" || rule.op === "notempty")) {
          return { ...rule, op: rule.op === "empty" ? "notempty" : "empty" };
        }
        return rule ? { type: "not", rule } : { type: "expression", expression: source };
      }
    }
    let match = source.match(/^file\.inFolder\((.*)\)$/);
    if (match) {
      const folders = this.parseBaseStringArguments(match[1])
        ?.map((folder) => folder.trim())
        .filter((folder) => folder.length > 0);
      if (folders?.length === 1) return { field: "folder", op: "inFolder", value: folders[0] };
      if (folders && folders.length > 1) {
        return {
          type: "group",
          logic: "or",
          rules: folders.map((folder) => ({ field: "folder", op: "inFolder", value: folder })),
        };
      }
    }
    match = source.match(/^file\.hasTag\((.*)\)$/);
    if (match) {
      const tags = this.parseBaseStringArguments(match[1])
        ?.map((tag) => tag.trim().replace(/^#/, ""))
        .filter((tag) => tag.length > 0);
      if (tags?.length === 1) return { field: "tags", op: "hasTag", value: tags[0] };
      if (tags && tags.length > 1) {
        return {
          type: "group",
          logic: "or",
          rules: tags.map((tag) => ({ field: "tags", op: "hasTag", value: tag })),
        };
      }
    }
    match = source.match(/^file\.hasProperty\((.*)\)$/);
    if (match) {
      const properties = this.parseBaseStringArguments(match[1])
        ?.map((property) => this.cleanBaseKey(property.trim()))
        .filter((property) => property.length > 0);
      if (properties?.length === 1) return { field: properties[0], op: "hasProperty" };
      if (properties && properties.length > 1) {
        return {
          type: "group",
          logic: "and",
          rules: properties.map((property) => ({ field: property, op: "hasProperty" })),
        };
      }
    }
    match = source.match(/^file\.hasLink\((.*)\)$/);
    if (match) {
      const link = this.parseBaseLinkTargetArgument(match[1]);
      if (link) return { field: "file.links", op: "hasLink", value: link };
    }
    match = source.match(/^(\/(?:\\.|[^/\\\n])*\/[a-z]*)\.matches\((.*)\)$/);
    if (match) {
      const field = this.parseBaseRuleFieldOperand(match[2]);
      if (!field || this.isUnsupportedBaseSourceRuleField(field)) {
        return { type: "expression", expression: source };
      }
      return { field, op: "matches", value: match[1] };
    }
    const comparison = this.splitBaseBinaryOperator(source, [">=", "<=", ">", "<"]);
    if (comparison) {
      const field = this.parseBaseRuleFieldOperand(comparison.left);
      const value = this.parseBaseComparisonValue(comparison.right);
      if (field && value && !this.isUnsupportedBaseSourceRuleField(field)) {
        const op = comparison.operator === ">" ? "gt" : comparison.operator === ">=" ? "gte" : comparison.operator === "<" ? "lt" : "lte";
        return { field, op, value };
      }
      const reversedField = this.parseBaseRuleFieldOperand(comparison.right);
      const reversedValue = this.parseBaseComparisonValue(comparison.left);
      if (!reversedField || !reversedValue || this.isUnsupportedBaseSourceRuleField(reversedField)) {
        return { type: "expression", expression: source };
      }
      const reversedOp = comparison.operator === ">" ? "lt" : comparison.operator === ">=" ? "lte" : comparison.operator === "<" ? "gt" : "gte";
      return { field: reversedField, op: reversedOp, value: reversedValue };
    }
    const equality = this.splitBaseBinaryOperator(source, ["===", "!==", "==", "!="]);
    if (equality) {
      let field = this.parseBaseRuleFieldOperand(equality.left);
      let value = this.parseBaseEqualityValue(equality.right);
      if (!field || !value) {
        field = this.parseBaseRuleFieldOperand(equality.right);
        value = this.parseBaseEqualityValue(equality.left);
      }
      if (!field || this.isUnsupportedBaseSourceRuleField(field)) return { type: "expression", expression: source };
      if (!value) return { type: "expression", expression: source };
      const notEqual = equality.operator === "!=" || equality.operator === "!==";
      const strict = equality.operator === "===" || equality.operator === "!==";
      if (strict) {
        if (value.kind === "date") return { type: "expression", expression: source };
        if (value.kind === "null") return { field, op: notEqual ? "strictNeq" : "strictEq", value: "null", valueType: "null" };
        return { field, op: notEqual ? "strictNeq" : "strictEq", value: value.value, valueType: value.valueType };
      }
      if (value.kind === "null") return { field, op: notEqual ? "notempty" : "empty" };
      if (value.kind === "date") return { field, op: notEqual ? "neq" : "eq", value: value.value, valueType: "date" };
      return { field, op: notEqual ? "neq" : "eq", value: value.value, valueType: value.valueType };
    }
    match = source.match(/^(.+?)\.contains\((.*)\)$/);
    if (match) {
      const field = this.parseBaseRuleFieldOperand(match[1]);
      const args = this.parseBaseContainmentArguments(match[2]);
      if (!field || args?.length !== 1 || this.isUnsupportedBaseSourceRuleField(field)) {
        return { type: "expression", expression: source };
      }
      const arg = this.normalizeBaseContainmentValueForField(field, args[0]);
      return { field, op: "contains", value: arg.value, valueType: arg.valueType };
    }
    match = source.match(/^(.+?)\.(containsAll|containsAny)\((.*)\)$/);
    if (match) {
      const field = this.parseBaseRuleFieldOperand(match[1]);
      const args = this.parseBaseContainmentArguments(match[3]);
      if (!field || !args?.length || this.isUnsupportedBaseSourceRuleField(field)) {
        return { type: "expression", expression: source };
      }
      const normalizedArgs = args.map((arg) => this.normalizeBaseContainmentValueForField(field, arg));
      if (normalizedArgs.length === 1) return { field, op: "contains", value: normalizedArgs[0].value, valueType: normalizedArgs[0].valueType };
      return {
        type: "group",
        logic: match[2] === "containsAll" ? "and" : "or",
        rules: normalizedArgs.map((arg) => ({ field, op: "contains", value: arg.value, valueType: arg.valueType })),
      };
    }
    match = source.match(/^(.+?)\.(startsWith|endsWith)\((.*)\)$/);
    if (match) {
      const field = this.parseBaseRuleFieldOperand(match[1]);
      const args = this.parseBaseStringArguments(match[3]);
      if (!field || args?.length !== 1 || this.isUnsupportedBaseSourceRuleField(field)) {
        return { type: "expression", expression: source };
      }
      return { field, op: match[2] as "startsWith" | "endsWith", value: args[0] };
    }
    match = source.match(/^!?\s*(.+?)\.isEmpty\(\s*\)$/);
    if (match) {
      const field = this.parseBaseRuleFieldOperand(match[1]);
      if (!field || this.isUnsupportedBaseSourceRuleField(field)) return { type: "expression", expression: source };
      return { field, op: source.startsWith("!") ? "notempty" : "empty" };
    }
    match = source.match(/^(.+?)\.isTruthy\(\s*\)$/);
    if (match) {
      const field = this.parseBaseRuleFieldOperand(match[1]);
      if (!field || this.isUnsupportedBaseSourceRuleField(field)) return { type: "expression", expression: source };
      return { field, op: "truthy" };
    }
    match = source.match(/^(.+?)\.isType\((.*)\)$/);
    if (match) {
      const field = this.parseBaseRuleFieldOperand(match[1]);
      const args = this.parseBaseStringArguments(match[2]);
      if (!field || args?.length !== 1 || this.isUnsupportedBaseSourceRuleField(field)) {
        return { type: "expression", expression: source };
      }
      return { field, op: "isType", value: args[0].trim() };
    }
    const truthyField = this.parseBaseRuleFieldOperand(source);
    if (truthyField && this.isBaseBareTruthyRuleField(truthyField)) return { field: truthyField, op: "truthy" };
    return { type: "expression", expression: source };
  }

  private parseBaseLogicalSourceRuleParts(parts: string[], logic: "and" | "or", fallbackExpression: string): SourceRuleNode {
    const rules = parts.map((part) => this.parseBaseSourceRuleExpression(part));
    if (rules.some((rule) => !rule)) return { type: "expression", expression: fallbackExpression };
    return { type: "group", logic, rules: rules as SourceRuleNode[] };
  }

  private splitBaseBinaryOperator(source: string, operators: string[]): { left: string; operator: string; right: string } | undefined {
    let depth = 0;
    let quote: string | null = null;
    let regex = false;
    for (let index = 0; index < source.length; index += 1) {
      const char = source[index];
      if (quote) {
        if (char === "\\") index += 1;
        else if (char === quote) quote = null;
        continue;
      }
      if (regex) {
        if (char === "\\") index += 1;
        else if (char === "/") regex = false;
        continue;
      }
      if (char === "\"" || char === "'" || char === "`") {
        quote = char;
        continue;
      }
      if (char === "/" && this.isBaseRegexStart(source, index)) {
        regex = true;
        continue;
      }
      if (char === "(" || char === "[" || char === "{") {
        depth += 1;
        continue;
      }
      if (char === ")" || char === "]" || char === "}") {
        depth = Math.max(0, depth - 1);
        continue;
      }
      if (depth !== 0) continue;
      for (const operator of operators) {
        if (!source.startsWith(operator, index)) continue;
        const left = source.slice(0, index).trim();
        const right = source.slice(index + operator.length).trim();
        return left && right ? { left, operator, right } : undefined;
      }
    }
    return undefined;
  }

  private parseBaseComparisonValue(rawValue: string): string | undefined {
    const value = rawValue.trim();
    const date = value.match(/^date\((.*)\)$/);
    if (date) {
      const args = this.parseBaseStringArguments(date[1]);
      return args?.length === 1 ? args[0] : undefined;
    }
    const number = this.parseBaseNumberValue(value);
    if (number != null) return number;
    const quoted = this.parseBaseStringArguments(value);
    if (quoted?.length === 1) return quoted[0];
    if (/^\d{4}-\d{2}-\d{2}(?:[T ][\d:.+-Z]*)?$/.test(value)) return value;
    return undefined;
  }

  private parseBaseEqualityValue(rawValue: string): { kind: "value"; value: string; valueType: "string" | "number" | "boolean" } | { kind: "date"; value: string } | { kind: "null" } | undefined {
    const value = rawValue.trim();
    if (value === "null") return { kind: "null" };
    if (value === "true" || value === "false") return { kind: "value", value, valueType: "boolean" };
    const date = value.match(/^date\((.*)\)$/);
    if (date) {
      const args = this.parseBaseStringArguments(date[1]);
      return args?.length === 1 ? { kind: "date", value: args[0] } : undefined;
    }
    const quoted = this.parseBaseStringArguments(value);
    if (quoted?.length === 1) return { kind: "value", value: quoted[0], valueType: "string" };
    const linkTarget = this.parseBaseLinkTargetValue(value);
    if (linkTarget) return { kind: "value", value: `[[${linkTarget}]]`, valueType: "string" };
    const number = this.parseBaseNumberValue(value);
    if (number != null) return { kind: "value", value: number, valueType: "number" };
    if (/^\d{4}-\d{2}-\d{2}(?:[T ][\d:.+-Z]*)?$/.test(value)) return { kind: "value", value, valueType: "string" };
    return undefined;
  }

  private parseBaseContainmentArguments(rawArgs: string): Array<{ value: string; valueType: "string" | "number" | "boolean" | "null" }> | undefined {
    const parts = this.splitBaseArguments(rawArgs);
    if (!parts) return undefined;
    const values: Array<{ value: string; valueType: "string" | "number" | "boolean" | "null" }> = [];
    for (const part of parts) {
      const source = part.trim();
      if (!source) return undefined;
      if (source.startsWith("[") && source.endsWith("]")) {
        const nested = this.parseBaseContainmentArguments(source.slice(1, -1));
        if (!nested) return undefined;
        values.push(...nested);
        continue;
      }
      const value = this.parseBaseContainmentValue(source);
      if (!value) return undefined;
      values.push(value);
    }
    return values;
  }

  private parseBaseContainmentValue(rawValue: string): { value: string; valueType: "string" | "number" | "boolean" | "null" } | undefined {
    const value = rawValue.trim();
    if (value === "null") return { value: "null", valueType: "null" };
    if (value === "true" || value === "false") return { value, valueType: "boolean" };
    const quoted = this.parseBaseStringArguments(value);
    if (quoted?.length === 1) return { value: quoted[0], valueType: "string" };
    const linkTarget = this.parseBaseLinkTargetValue(value);
    if (linkTarget) return { value: `[[${linkTarget}]]`, valueType: "string" };
    const number = this.parseBaseNumberValue(value);
    if (number != null) return { value: number, valueType: "number" };
    if (/^\d{4}-\d{2}-\d{2}(?:[T ][\d:.+-Z]*)?$/.test(value)) return { value, valueType: "string" };
    return undefined;
  }

  private normalizeBaseContainmentValueForField(
    field: string,
    value: { value: string; valueType: "string" | "number" | "boolean" | "null" }
  ): { value: string; valueType: "string" | "number" | "boolean" | "null" } {
    if ((field === "tags" || field === "file.tags") && value.valueType === "string") {
      return { ...value, value: value.value.trim().replace(/^#/, "") };
    }
    return value;
  }

  private parseBaseNumberValue(rawValue: string): string | undefined {
    const value = rawValue.trim();
    if (/^-?\d+(?:\.\d+)?$/.test(value)) return value;
    const number = value.match(/^number\((.*)\)$/);
    if (!number) return undefined;
    const parts = this.splitBaseArguments(number[1]);
    if (!parts || parts.length !== 1) return undefined;
    const literal = this.parseBaseStaticNumberArgument(parts[0]);
    if (literal === undefined) return undefined;
    const parsed = Number(literal);
    return Number.isFinite(parsed) ? String(parsed) : undefined;
  }

  private parseBaseStaticNumberArgument(rawValue: string): string | number | boolean | null | undefined {
    const value = rawValue.trim();
    if (value === "null") return null;
    if (value === "true") return true;
    if (value === "false") return false;
    if (/^-?\d+(?:\.\d+)?$/.test(value)) return value;
    const quoted = this.parseBaseStringArguments(value);
    return quoted?.length === 1 ? quoted[0] : undefined;
  }

  private parseBaseLinkTargetArgument(rawArgs: string): string | undefined {
    const parts = this.splitBaseArguments(rawArgs);
    if (!parts || parts.length !== 1) return undefined;
    return this.parseBaseLinkTargetValue(parts[0]);
  }

  private parseBaseLinkTargetValue(rawValue: string): string | undefined {
    const value = rawValue.trim();
    const quoted = this.parseBaseStringArguments(value);
    if (quoted?.length === 1) return quoted[0].trim() || undefined;
    const file = value.match(/^file\((.*)\)$/);
    if (file) {
      const args = this.parseBaseStringArguments(file[1]);
      return args?.length === 1 ? args[0].trim() || undefined : undefined;
    }
    const link = value.match(/^link\((.*)\)$/);
    if (link) {
      const args = this.parseBaseStringArguments(link[1]);
      return args && args.length >= 1 && args.length <= 2 ? args[0].trim() || undefined : undefined;
    }
    return undefined;
  }

  private parseBaseRuleFieldOperand(rawField: string): string | undefined {
    const field = this.stripBaseOuterParens(rawField.trim());
    const filePropertyBracket = field.match(/^file\.properties\[\s*(["'])([\s\S]+?)\1\s*\]$/);
    if (filePropertyBracket) {
      const key = filePropertyBracket[2].trim();
      return key ? key : undefined;
    }
    const bracket = field.match(/^(file|formula|note|properties)\[\s*(["'])([\s\S]+?)\2\s*\]$/);
    if (bracket) {
      const key = bracket[3].trim();
      if (!key) return undefined;
      if (bracket[1] === "note" || bracket[1] === "properties") return key;
      return `${bracket[1]}.${key}`;
    }
    if (/^(file|formula|note|properties)\.[^\s!=<>()[\]]+$/.test(field) || /^[^\s!=<>()[\].]+$/.test(field)) {
      return this.cleanBaseKey(field);
    }
    return undefined;
  }

  private isBaseBareTruthyRuleField(field: string): boolean {
    if (this.isUnsupportedBaseSourceRuleField(field)) return false;
    return !new Set([
      "Array",
      "Boolean",
      "Math",
      "Number",
      "Object",
      "String",
      "date",
      "duration",
      "escapeHTML",
      "false",
      "file",
      "formula",
      "html",
      "icon",
      "link",
      "list",
      "max",
      "min",
      "note",
      "now",
      "null",
      "properties",
      "random",
      "this",
      "today",
      "true",
    ]).has(field);
  }

  private isUnsupportedBaseSourceRuleField(field: string): boolean {
    return field.startsWith("file.") && !isBaseFileField(field);
  }

  private stripBaseOuterParens(source: string): string {
    const trimmed = source.trim();
    if (!trimmed.startsWith("(") || !trimmed.endsWith(")")) return trimmed;
    let depth = 0;
    let quote: string | null = null;
    for (let index = 0; index < trimmed.length; index += 1) {
      const char = trimmed[index];
      if (quote) {
        if (char === "\\") index += 1;
        else if (char === quote) quote = null;
        continue;
      }
      if (char === "\"" || char === "'") {
        quote = char;
        continue;
      }
      if (char === "(") depth += 1;
      if (char === ")") depth -= 1;
      if (depth === 0 && index < trimmed.length - 1) return trimmed;
    }
    return depth === 0 ? trimmed.slice(1, -1).trim() : trimmed;
  }

  private splitBaseLogicalExpression(source: string, operator: "&&" | "||"): string[] | undefined {
    const parts: string[] = [];
    let start = 0;
    let depth = 0;
    let quote: string | null = null;
    let regex = false;
    for (let index = 0; index < source.length; index += 1) {
      const char = source[index];
      if (quote) {
        if (char === "\\") index += 1;
        else if (char === quote) quote = null;
        continue;
      }
      if (regex) {
        if (char === "\\") index += 1;
        else if (char === "/") regex = false;
        continue;
      }
      if (char === "\"" || char === "'" || char === "`") {
        quote = char;
        continue;
      }
      if (char === "/" && this.isBaseRegexStart(source, index)) {
        regex = true;
        continue;
      }
      if (char === "(" || char === "[" || char === "{") depth += 1;
      else if (char === ")" || char === "]" || char === "}") depth = Math.max(0, depth - 1);
      if (depth === 0 && source.startsWith(operator, index)) {
        const part = source.slice(start, index).trim();
        if (!part) return undefined;
        parts.push(part);
        index += operator.length - 1;
        start = index + 1;
      }
    }
    if (parts.length === 0) return undefined;
    const tail = source.slice(start).trim();
    if (!tail) return undefined;
    parts.push(tail);
    return parts;
  }

  private isBaseRegexStart(source: string, slashIndex: number): boolean {
    for (let index = slashIndex - 1; index >= 0; index -= 1) {
      const char = source[index];
      if (/\s/.test(char)) continue;
      return "([{=!:,&|?".includes(char);
    }
    return true;
  }

  private splitBaseArguments(source: string): string[] | undefined {
    const parts: string[] = [];
    let start = 0;
    let depth = 0;
    let quote: string | null = null;
    for (let index = 0; index < source.length; index += 1) {
      const char = source[index];
      if (quote) {
        if (char === "\\") index += 1;
        else if (char === quote) quote = null;
        continue;
      }
      if (char === "\"" || char === "'") {
        quote = char;
        continue;
      }
      if (char === "(" || char === "[" || char === "{") depth += 1;
      else if (char === ")" || char === "]" || char === "}") depth = Math.max(0, depth - 1);
      if (depth === 0 && char === ",") {
        const part = source.slice(start, index).trim();
        if (!part) return undefined;
        parts.push(part);
        start = index + 1;
      }
    }
    if (quote || depth !== 0) return undefined;
    const tail = source.slice(start).trim();
    if (!tail && parts.length > 0) return undefined;
    if (tail) parts.push(tail);
    return parts;
  }

  private parseBaseStringArguments(rawArgs: string): string[] | undefined {
    const values: string[] = [];
    let index = 0;
    while (index < rawArgs.length) {
      while (index < rawArgs.length && /\s/.test(rawArgs[index])) index += 1;
      if (index >= rawArgs.length) break;
      const quote = rawArgs[index];
      if (quote !== "\"" && quote !== "'") return undefined;
      index += 1;
      let value = "";
      let closed = false;
      while (index < rawArgs.length) {
        const char = rawArgs[index];
        if (char === "\\") {
          index += 1;
          if (index >= rawArgs.length) return undefined;
          value += rawArgs[index];
          index += 1;
          continue;
        }
        if (char === quote) {
          closed = true;
          index += 1;
          break;
        }
        value += char;
        index += 1;
      }
      if (!closed) return undefined;
      values.push(value);
      while (index < rawArgs.length && /\s/.test(rawArgs[index])) index += 1;
      if (index >= rawArgs.length) break;
      if (rawArgs[index] !== ",") return undefined;
      index += 1;
      while (index < rawArgs.length && /\s/.test(rawArgs[index])) index += 1;
      if (index >= rawArgs.length) return undefined;
    }
    return values;
  }

  /** Assign column widths based on actual data: min(label_or_value_width, max_width) */
  private assignColumnWidthsFromData(config: DatabaseConfig): void {
    // Only assign widths to columns that don't already have one
    const columnsNeedingWidth = config.schema.columns.filter(c => !c.width);
    if (columnsNeedingWidth.length === 0) return;

    const MAX_COL_WIDTH = 250;
    const CHAR_WIDTH = 8;
    const PADDING = 32;

    const longestValues = new Map<string, number>();
    for (const col of columnsNeedingWidth) {
      longestValues.set(col.key, col.label.length);
    }

    const records = this.dataSource.getRecordsForDatabase(config);
    for (const record of records.slice(0, 200)) {
      const f = record.file;
      const fm = record.frontmatter;
      const cache = this.app.metadataCache.getFileCache(f);
      for (const col of columnsNeedingWidth) {
        if (isBaseFileField(col.key)) {
          const val = getFileFieldValue(f, col.key, fm, cache, this.app);
          if (val == null) continue;
          const len = Array.isArray(val)
            ? Math.max(...val.map((item) => safeString(item).length), 0)
            : typeof val === "object"
              ? JSON.stringify(val).length
              : safeString(val).length;
          if (len > (longestValues.get(col.key) || 0)) longestValues.set(col.key, len);
          continue;
        }
        const val = fm[col.key];
        if (val == null) continue;
        const len = Array.isArray(val)
          ? Math.max(...val.map((v: unknown) => safeString(v).length))
          : safeString(val).length;
        if (len > (longestValues.get(col.key) || 0)) longestValues.set(col.key, len);
      }
    }

    for (const col of columnsNeedingWidth) {
      const charLen = longestValues.get(col.key) || col.label.length;
      col.width = Math.min(charLen * CHAR_WIDTH + PADDING, MAX_COL_WIDTH);
    }
  }

  private extractListSectionValues(source: string, sectionName: string): string[] {
    const lines = source.split("\n");
    const values: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const match = lines[i].match(new RegExp(`^(\\s*)${sectionName}:\\s*$`));
      if (!match) continue;
      const baseIndent = match[1].length;
      for (let j = i + 1; j < lines.length; j++) {
        const line = lines[j];
        if (!line.trim()) continue;
        const indent = line.match(/^(\s*)/)?.[1].length || 0;
        if (indent <= baseIndent) break;
        const pairItem = line.match(/^\s*-\s*[\w-]+\s*:\s*(.+?)\s*$/);
        if (pairItem) { values.push(pairItem[1].trim()); continue; }
        const item = line.match(/^\s*-\s*(.+?)\s*$/);
        if (item) values.push(item[1].trim());
      }
    }
    return values.filter(Boolean);
  }

  /** File-open and layout-change often describe the same navigation. Scan once. */
  private scheduleDatabaseTabMark(): void {
    if (this.pendingTabMark !== null) return;
    this.pendingTabMark = window.setTimeout(() => {
      this.pendingTabMark = null;
      this.markDatabaseFileTabs();
    }, 50);
  }

  private markDatabaseFileTabs(): void {
    const applyTabState = (leaf: WorkspaceLeaf, isDatabaseFile: boolean, containerEl?: HTMLElement): void => {
      const tabHeaderEl = (leaf as unknown as { tabHeaderEl?: HTMLElement }).tabHeaderEl;
      tabHeaderEl?.toggleClass("note-database-file-tab", isDatabaseFile);
      containerEl?.toggleClass("note-database-file-leaf", isDatabaseFile);
    };

    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view as unknown as { file?: TFile; containerEl?: HTMLElement };
      const file = view.file;
      applyTabState(leaf, file instanceof TFile && this.dataSource.getDatabaseFileState(file).kind === "ready", view?.containerEl);
    }
    for (const leaf of this.app.workspace.getLeavesOfType(DATABASE_FILE_VIEW_TYPE)) {
      const file = this.getLeafFile(leaf);
      applyTabState(leaf, !!file && this.dataSource.getDatabaseFileState(file).kind === "ready", leaf.view.containerEl);
    }
    // 标记文件列表中的数据库文件
    this.markDatabaseFilesInExplorer();
  }

  private markDatabaseFilesInExplorer(): void {
    const fileExplorers = this.app.workspace.getLeavesOfType("file-explorer");
    for (const leaf of fileExplorers) {
      const container = leaf.view.containerEl;
      // 查找所有文件条目：.tree-item.nav-file > .tree-item-self[data-path]
      const fileItems = container.querySelectorAll<HTMLElement>(".tree-item.nav-file");
      for (const item of fileItems) {
        const self = item.querySelector<HTMLElement>(".tree-item-self[data-path]");
        const path = self?.getAttribute("data-path");
        if (!path) continue;
        const file = this.app.vault.getAbstractFileByPath(path);
        const isDb = file instanceof TFile && this.dataSource.getDatabaseFileState(file).kind === "ready";

        const existingBadge = item.querySelector(".nav-file-tag.note-database-tag");
        if (isDb && !existingBadge) {
          if (self) {
            self.createDiv({ cls: "nav-file-tag note-database-tag", text: "DB" });
          }
        } else if (!isDb && existingBadge) {
          existingBadge.remove();
        }
      }
    }
  }

  /** Migrate legacy settings-based databases to vault files. */
  private async migrateDatabasesToFiles(): Promise<void> {
    const databases = this.getLegacySettingsDatabases();
    if (databases.length === 0) return;

    const failed: typeof databases = [];
    let migrated = 0;
    for (const db of databases) {
      try {
        // Migrate dashboardDisplayWidth → displayWidth on each view
        for (const view of db.views || []) {
          const viewRecord = view as unknown as Record<string, unknown>;
          if (viewRecord.dashboardDisplayWidth && !view.displayWidth) {
            view.displayWidth = viewRecord.dashboardDisplayWidth as ViewConfig["displayWidth"];
          }
          delete viewRecord.dashboardDisplayWidth;
        }
        const uniqueName = this.getUniqueDatabaseName(db.name || t("common.database"));
        db.name = uniqueName;
        await this.dataSource.createViewDefFile(
          this.settings.databaseFolder || DEFAULT_SETTINGS.databaseFolder,
          uniqueName,
          db
        );
        migrated++;
      } catch (err) {
        console.error(`Note Database: failed to migrate database "${db.name}":`, err);
        failed.push(db);
      }
    }

    // Only clear successfully migrated databases; keep failed ones so the user
    // can retry after fixing the underlying issue (e.g. folder permissions).
    this.setLegacySettingsDatabases(failed);
    // Only mark migration complete when every database was migrated.
    this.settings.databasesMigrated = failed.length === 0;
    delete (this.settings as unknown as Record<string, unknown>)["dashboardInitialSource"];
    await this.saveSettings();

    if (migrated > 0) {
      new Notice(t("notice.databasesMigrated", { count: migrated }));
      // Refresh the dashboard view if open
      const dbView = this.getActiveDbView();
      if (dbView) {
        dbView.updateConfigs(
          this.settings.databaseFileOrder || [],
          this.settings.statusPresets || DEFAULT_SETTINGS.statusPresets,
          this.settings.defaultStatusPresetId,
          this.settings.databaseFolder || DEFAULT_SETTINGS.databaseFolder
        );
      }
    }
  }

  private getLegacySettingsDatabases(): DatabaseConfig[] {
    const value = (this.settings as unknown as { databases?: unknown }).databases;
    return Array.isArray(value) ? value as DatabaseConfig[] : [];
  }

  private setLegacySettingsDatabases(databases: DatabaseConfig[]): void {
    (this.settings as unknown as { databases: DatabaseConfig[] }).databases = databases;
  }

  onunload(): void {
    clearDatabaseNoteReturn(this.app);
    this.closeReminderWindows();
    this.recordReminderService?.destroy();
    this.recordReminderService = undefined;
    if (this.pendingTabMark !== null) {
      window.clearTimeout(this.pendingTabMark);
      this.pendingTabMark = null;
    }
    if (this.pendingVaultPropertyRefresh !== null) {
      window.clearTimeout(this.pendingVaultPropertyRefresh);
      this.pendingVaultPropertyRefresh = null;
    }
    this.databaseOpenRequest++;
    if (this.pendingDatabaseFileOpen !== null) {
      window.clearTimeout(this.pendingDatabaseFileOpen);
      this.pendingDatabaseFileOpen = null;
    }
    this.computedSyncService?.destroy();
    this.computedSyncService = undefined;
    this.dataSource.destroy();
  }
}

interface ImportedMarkdownPage {
  frontmatter: Record<string, unknown>;
  body: string;
}

interface CsvMarkdownMetadata {
  format: string;
  version?: number;
  database?: DatabaseConfig;
  activeViewId?: string;
  includeFrontmatter?: boolean;
}

interface CsvMarkdownImportResult {
  databaseName: string;
  targetFolder: string;
  csvFiles: File[];
  markdownFiles: File[];
  metadataFile: File | null;
}

class CsvMarkdownImportModal extends Modal {
  private resolve?: (result: CsvMarkdownImportResult | null) => void;
  private csvFiles: File[] = [];
  private markdownFiles: File[] = [];
  private metadataFile: File | null = null;
  private databaseName = "";
  private targetFolder = "";

  constructor(app: App, private defaultFolder: string) {
    super(app);
  }

  openAndWait(): Promise<CsvMarkdownImportResult | null> {
    return new Promise((resolve) => {
      this.resolve = resolve;
      super.open();
    });
  }

  onOpen(): void {
    this.render();
  }

  onClose(): void {
    this.contentEl.empty();
    this.resolve?.(null);
    this.resolve = undefined;
  }

  private render(): void {
    this.contentEl.empty();
    this.contentEl.addClass("note-database-modal");
    this.contentEl.createEl("h3", { text: t("csvMarkdownImport.title") });
    makeModalDraggable(this);
    this.contentEl.createDiv({ cls: "db-panel-empty", text: t("csvMarkdownImport.desc") });

    const csvRow = this.contentEl.createDiv({ cls: "db-panel-row db-csv-markdown-import-row" });
    csvRow.createSpan({ text: t("csvMarkdownImport.csv") });
    const csvInput = csvRow.createEl("input", { attr: { type: "file", accept: ".csv,text/csv", multiple: "true" } });
    csvInput.addClass("db-hidden-file-input");
    const csvPicker = csvRow.createDiv({ cls: "db-file-picker" });
    const csvButton = csvPicker.createEl("button", { text: t("csvMarkdownImport.chooseCsv"), attr: { type: "button" } });
    const csvLabel = csvPicker.createSpan({ cls: "db-file-picker-label", text: t("csvMarkdownImport.noFile") });
    csvButton.onclick = () => csvInput.click();
    csvInput.onchange = () => {
      this.csvFiles = Array.from(csvInput.files || []);
      csvLabel.textContent = this.csvFiles.length > 1
        ? t("csvMarkdownImport.filesSelected", { count: this.csvFiles.length })
        : this.csvFiles[0]?.name || t("csvMarkdownImport.noFile");
      if (this.csvFiles[0] && !this.databaseName) {
        this.databaseName = this.csvFiles[0].name.replace(/\.csv$/i, "");
        nameInput.value = this.databaseName;
        folderInput.value = this.getDefaultTargetFolder();
      }
      importBtn.disabled = this.csvFiles.length === 0;
    };

    const mdRow = this.contentEl.createDiv({ cls: "db-panel-row db-csv-markdown-import-row" });
    mdRow.createSpan({ text: t("csvMarkdownImport.markdown") });
    const mdInput = mdRow.createEl("input", { attr: { type: "file", accept: ".md,.markdown,text/markdown", multiple: "true" } });
    mdInput.addClass("db-hidden-file-input");
    const mdPicker = mdRow.createDiv({ cls: "db-file-picker" });
    const mdButton = mdPicker.createEl("button", { text: t("csvMarkdownImport.chooseMarkdown"), attr: { type: "button" } });
    const mdLabel = mdPicker.createSpan({ cls: "db-file-picker-label", text: t("csvMarkdownImport.noFile") });
    mdButton.onclick = () => mdInput.click();
    mdInput.onchange = () => {
      this.markdownFiles = Array.from(mdInput.files || []);
      mdLabel.textContent = this.markdownFiles.length > 0
        ? t("csvMarkdownImport.filesSelected", { count: this.markdownFiles.length })
        : t("csvMarkdownImport.noFile");
    };

    const metadataRow = this.contentEl.createDiv({ cls: "db-panel-row db-csv-markdown-import-row" });
    metadataRow.createSpan({ text: t("csvMarkdownImport.metadata") });
    const metadataInput = metadataRow.createEl("input", { attr: { type: "file", accept: ".json,application/json" } });
    metadataInput.addClass("db-hidden-file-input");
    const metadataPicker = metadataRow.createDiv({ cls: "db-file-picker" });
    const metadataButton = metadataPicker.createEl("button", { text: t("csvMarkdownImport.chooseMetadata"), attr: { type: "button" } });
    const metadataLabel = metadataPicker.createSpan({ cls: "db-file-picker-label", text: t("csvMarkdownImport.noFile") });
    metadataButton.onclick = () => metadataInput.click();
    metadataInput.onchange = () => {
      this.metadataFile = metadataInput.files?.[0] || null;
      metadataLabel.textContent = this.metadataFile?.name || t("csvMarkdownImport.noFile");
    };

    const nameRow = this.contentEl.createDiv({ cls: "db-panel-row db-csv-markdown-import-row" });
    nameRow.createSpan({ text: t("csvMarkdownImport.databaseName") });
    const nameInput = nameRow.createEl("input", { attr: { type: "text" } });
    nameInput.value = this.databaseName;
    nameInput.oninput = () => {
      this.databaseName = nameInput.value.trim();
      folderInput.value = this.getDefaultTargetFolder();
    };

    const folderRow = this.contentEl.createDiv({ cls: "db-panel-row db-csv-markdown-import-row" });
    folderRow.createSpan({ text: t("csvMarkdownImport.targetFolder") });
    const folderInput = folderRow.createEl("input", { attr: { type: "text" } });
    folderInput.value = this.getDefaultTargetFolder();
    folderInput.oninput = () => {
      this.targetFolder = folderInput.value.trim();
    };

    const actions = this.contentEl.createDiv({ cls: "db-modal-actions" });
    actions.createEl("button", { text: t("common.cancel") }).onclick = () => this.close();
    const importBtn = actions.createEl("button", {
      cls: "mod-cta",
      text: t("csvMarkdownImport.import"),
      attr: { type: "button" },
    });
    importBtn.disabled = true;
    importBtn.onclick = () => {
      if (this.csvFiles.length === 0) return;
      const result: CsvMarkdownImportResult = {
        databaseName: this.databaseName || this.csvFiles[0].name.replace(/\.csv$/i, ""),
        targetFolder: this.targetFolder || folderInput.value.trim() || this.getDefaultTargetFolder(),
        csvFiles: this.csvFiles,
        markdownFiles: this.markdownFiles,
        metadataFile: this.metadataFile,
      };
      const resolve = this.resolve;
      this.resolve = undefined;
      this.close();
      resolve?.(result);
    };
  }

  private getDefaultTargetFolder(): string {
    const name = this.databaseName || this.csvFiles[0]?.name.replace(/\.csv$/i, "") || "CSV Markdown import";
    const folder = this.defaultFolder || "Databases";
    return normalizePath(`${folder}/${name}`);
  }
}

class DatabasePickerModal extends FuzzySuggestModal<{ file: TFile; label: string }> {
  private chosen = false;
  constructor(
    app: App,
    private entries: Array<{ file: TFile; config: { name?: string } }>,
    private onChoose: (entry: { file: TFile }) => void,
    private onCancel: () => void,
  ) {
    super(app);
    this.setPlaceholder(t("command.openQuickForm"));
    this.emptyStateText = t("settings.databaseFiles.emptyHint");
  }

  getItems(): Array<{ file: TFile; label: string }> {
    return this.entries.map((entry) => ({
      file: entry.file,
      label: `${entry.config.name || entry.file.basename} (${entry.file.path})`,
    }));
  }

  getItemText(item: { file: TFile; label: string }): string {
    return item.label;
  }

  onChooseItem(item: { file: TFile }): void {
    this.chosen = true;
    this.onChoose(item);
  }

  onClose(): void {
    super.onClose();
    if (!this.chosen) this.onCancel();
  }
}

class BaseFileSuggestModal extends FuzzySuggestModal<TFile> {
  constructor(
    app: App,
    private files: TFile[],
    private onChoose: (file: TFile) => void
  ) {
    super(app);
    this.setPlaceholder(t("baseImport.chooseBaseFilePlaceholder"));
    this.emptyStateText = t("settings.databaseFiles.emptyHint");
  }

  getItems(): TFile[] {
    return this.files;
  }

  getItemText(file: TFile): string {
    return file.path;
  }

  onOpen(): void {
    void super.onOpen();
    this.titleEl.setText(t("baseImport.chooseBaseFile"));
  }

  onChooseItem(file: TFile): void {
    this.onChoose(file);
  }
}
