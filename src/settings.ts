import { App, Modal, Notice, Platform, PluginSettingTab, Setting, setIcon, setTooltip, type ButtonComponent, type ToggleComponent } from "obsidian";
import { makeModalDraggable } from "./views/modals/ModalDrag";
import NoteDatabasePlugin from "./main";
import { DatabaseConfig, PluginSettings, TrashedDatabase } from "./data/types";
import { LocaleCode, setLocale, t } from "./i18n";
import { DeleteDatabaseModal } from "./views/modals/DeleteDatabaseModal";
import { DEFAULT_STATUS_PRESET_ID, getBuiltinStatusPresets, normalizeStatusPresets, resolveDefaultStatusPresetId } from "./data/ColumnTypes";
import { StatusPresetManagerModal } from "./views/modals/StatusPresetManagerModal";
import { AddDatabaseModal } from "./views/modals/AddDatabaseModal";
import { createDatabaseFromModalResult } from "./views/modals/AddDatabaseFlow";
import { DatabaseFileEntry, moveDatabaseFilePath, sortDatabaseFileEntries } from "./data/DatabaseFileOrder";
import { confirmWithModal } from "./views/modals/ConfirmModal";
import { createDropdownField, DropdownOption } from "./views/DropdownField";
import { normalizeRecordReminderPreferences, type RecordReminderPreferences } from "./data/RecordReminders";
import { isHTMLElement } from "./views/DomGuards";
import { normalizeSettingsFolding } from "./data/SettingsFolding";
import { NewViewDefaultsModal } from "./views/modals/NewViewDefaultsModal";
import { SettingsFoldingModal } from "./views/modals/SettingsFoldingModal";

/** Default databases shipped with the plugin. Keep empty for a neutral marketplace first run. */
export const DEFAULT_DATABASES: DatabaseConfig[] = [];

// Keep for migration compatibility
export const DEFAULT_VIEWS = DEFAULT_DATABASES;

export const DEFAULT_SETTINGS = {
  databases: DEFAULT_DATABASES,
  databaseFolder: "database",
  databaseFileOrder: [] as string[],
  databaseFileOrderMigrated: false,
  databaseFilesAlwaysOpenInNewTab: false,
  databaseFilesPreventDuplicateTabs: true,
  statusPresets: getBuiltinStatusPresets(),
  defaultStatusPresetId: DEFAULT_STATUS_PRESET_ID,
  recentRecordIcons: [] as string[],
  showDatabaseIcon: true,
  showToolbarBadges: true,
  embeddedDatabaseReadOnly: true,
  lastChangelogVersion: "",
  language: "system" as LocaleCode,
};

export function createDefaultSettings(): PluginSettings {
  return {
    databases: [],
    settingsFolding: normalizeSettingsFolding(undefined),
    recordReminderPreferences: normalizeRecordReminderPreferences(undefined),
    databaseFolder: DEFAULT_SETTINGS.databaseFolder,
    databaseFileOrder: [],
    databaseFileOrderMigrated: false,
    databaseFilesAlwaysOpenInNewTab: DEFAULT_SETTINGS.databaseFilesAlwaysOpenInNewTab,
    databaseFilesPreventDuplicateTabs: DEFAULT_SETTINGS.databaseFilesPreventDuplicateTabs,
    statusPresets: getBuiltinStatusPresets(),
    defaultStatusPresetId: DEFAULT_SETTINGS.defaultStatusPresetId,
    recentRecordIcons: [],
    showDatabaseIcon: DEFAULT_SETTINGS.showDatabaseIcon,
    showToolbarBadges: DEFAULT_SETTINGS.showToolbarBadges,
    embeddedDatabaseReadOnly: DEFAULT_SETTINGS.embeddedDatabaseReadOnly,
    lastChangelogVersion: DEFAULT_SETTINGS.lastChangelogVersion,
    language: DEFAULT_SETTINGS.language,
  };
}

export class SettingsTab extends PluginSettingTab {
  private plugin: NoteDatabasePlugin;
  private stopDesktopReminderRefresh?: () => void;
  private savingCreationWidth = false;
  private refreshCreationWidth?: (previous?: HTMLButtonElement) => void;
  /** 文件型数据库拖拽排序状态 */
  private draggedFileEntry: DatabaseFileEntry | null = null;

  constructor(app: App, plugin: NoteDatabasePlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  hide(): void {
    this.refreshCreationWidth = undefined;
    this.stopDesktopReminderRefresh?.();
    this.stopDesktopReminderRefresh = undefined;
  }

  display(): void {
    this.hide();
    const { containerEl } = this;
    containerEl.empty();

    containerEl.addClass("note-database-settings");
    new Setting(containerEl).setName(t("settings.title")).setHeading();

    // 分组 1：通用设置
    const general = this.createSettingGroup(containerEl, "settings.groups.general");
    const languageSetting = new Setting(general)
      .setName(t("settings.language.name"))
      .setDesc(t("settings.language.desc"));
    this.renderSettingsDropdown(languageSetting.controlEl, {
      label: t("settings.language.name"),
      options: [
        { value: "system", text: t("settings.language.system") },
        { value: "en", text: t("settings.language.en") },
        { value: "zh-CN", text: t("settings.language.zhCN") },
        { value: "zh-TW", text: t("settings.language.zhTW") },
      ],
      value: this.plugin.settings.language || "system",
      onChange: async (value) => {
        this.plugin.settings.language = value as LocaleCode;
        setLocale(this.plugin.settings.language);
        this.plugin.refreshCommandNames();
        await this.plugin.saveSettings();
        this.display();
      },
    });
    new Setting(general)
      .setName(t("settings.databaseFolder.name"))
      .setDesc(t("settings.databaseFolder.desc"))
      .addText((text) =>
        text
          .setPlaceholder("Database")
          .setValue(this.plugin.settings.databaseFolder || "database")
          .onChange(async (value) => {
            this.plugin.settings.databaseFolder = value.trim() || "database";
            await this.plugin.saveSettings();
          })
      );
    new Setting(general)
      .setName(t("settings.databaseFilesAlwaysOpenInNewTab.name"))
      .setDesc(t("settings.databaseFilesAlwaysOpenInNewTab.desc"))
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.databaseFilesAlwaysOpenInNewTab === true)
          .onChange(async (value) => {
            this.plugin.settings.databaseFilesAlwaysOpenInNewTab = value;
            await this.plugin.saveSettings();
          })
      );
    new Setting(general)
      .setName(t("settings.databaseFilesPreventDuplicateTabs.name"))
      .setDesc(t("settings.databaseFilesPreventDuplicateTabs.desc"))
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.databaseFilesPreventDuplicateTabs !== false)
          .onChange(async (value) => {
            this.plugin.settings.databaseFilesPreventDuplicateTabs = value;
            await this.plugin.saveSettings();
          })
      );
    new Setting(general)
      .setName(t("settings.showDatabaseIcon.name"))
      .setDesc(t("settings.showDatabaseIcon.desc"))
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.showDatabaseIcon !== false)
          .onChange(async (value) => {
            this.plugin.settings.showDatabaseIcon = value;
            await this.plugin.saveSettings();
            this.app.workspace.trigger("database-icon-visibility-change");
          })
      );
    new Setting(general)
      .setName(t("settings.showToolbarBadges.name"))
      .setDesc(t("settings.showToolbarBadges.desc"))
      .addToggle(toggle => toggle
        .setValue(this.plugin.settings.showToolbarBadges !== false)
        .onChange(async value => {
          this.plugin.settings.showToolbarBadges = value;
          await this.plugin.saveSettings();
          this.app.workspace.trigger("note-database-toolbar-badges-change");
        }));
    new Setting(general)
      .setName(t("settings.embeddedDatabaseReadOnly.name"))
      .setDesc(t("settings.embeddedDatabaseReadOnly.desc"))
      .addToggle((toggle) => toggle
        .setValue(this.plugin.settings.embeddedDatabaseReadOnly !== false)
        .onChange(async (value) => {
          this.plugin.settings.embeddedDatabaseReadOnly = value;
          await this.plugin.saveSettings();
        }));

    this.renderCreationDefaults(containerEl);
    this.renderSettingsFolding(containerEl);

    // 分组 2：数据管理
    this.renderReminderPreferences(containerEl);

    const dataMgmt = this.createSettingGroup(containerEl, "settings.groups.dataManagement");
    new Setting(dataMgmt)
      .setName(t("settings.csvMarkdownTransfer.name"))
      .setDesc(t("settings.csvMarkdownTransfer.desc"))
      .addButton((btn) =>
        btn.setButtonText(t("settings.csvMarkdownTransfer.import")).onClick(() => {
          void this.plugin.importCsvMarkdownFiles();
        })
      )
      .addButton((btn) =>
        btn.setButtonText(t("settings.csvMarkdownTransfer.export")).onClick(() => {
          void this.plugin.exportCurrentViewAsCsvMarkdownZip();
        })
      );
    // 回收站入口（在数据管理分组中）
    const trashCount = this.plugin.settings.trashedDatabases?.length ?? 0;
    new Setting(dataMgmt)
      .setName(t("settings.trash.name"))
      .setDesc(t("settings.trash.manageDesc"))
      .addButton((btn) =>
        btn.setButtonText(`${t("settings.trash.name")}${trashCount > 0 ? ` (${trashCount})` : ""}`).onClick(() => {
          new TrashManagerModal(this.app, this.plugin, () => this.display()).open();
        })
      );

    // 分组 3：全局状态预设
    const presets = this.createSettingGroup(containerEl, "settings.groups.statusPresets");
    this.renderGlobalStatusPresetSetting(presets);

    // 分组 4：数据库
    const dbFilesGroup = containerEl.createDiv({ cls: "setting-group", attr: { id: "db-settings-database-group" } });
    dbFilesGroup.createDiv({ cls: "setting-group-title", text: t("settings.groups.databaseFiles") });
    dbFilesGroup.createDiv({ cls: "setting-group-desc", text: t("settings.groups.databaseFiles.desc") });
    const dbFiles = dbFilesGroup.createDiv({ cls: "setting-group-body" });
    this.renderAddDatabaseButton(dbFiles);
    const files = sortDatabaseFileEntries(this.plugin.dataSource.getViewDefFiles(), this.plugin.settings.databaseFileOrder || []);
    if (files.length === 0) {
      dbFiles.createDiv({ cls: "db-panel-empty", text: t("settings.databaseFiles.emptyHint") });
    } else {
      const list = dbFiles.createDiv({ cls: "db-settings-database-list" });
      for (let i = 0; i < files.length; i++) {
        this.renderFileDatabaseCard(list, files, i);
      }
    }
  }

  private renderCreationDefaults(parent: HTMLElement): void {
    const group = this.createSettingGroup(parent, "settings.creationDefaults.title");
    const width = new Setting(group)
      .setName(t("settings.creationDefaults.displayWidth"))
      .setDesc(t("settings.creationDefaults.displayWidthDesc"));
    const widthLabel = t("settings.creationDefaults.displayWidth");
    const renderWidth = (previous?: HTMLButtonElement): void => {
      const doc = width.controlEl.ownerDocument;
      const restoreFocus = previous && width.controlEl.contains(previous) &&
        (doc.activeElement === doc.body || doc.activeElement === previous);
      width.controlEl.empty();
      const control = this.renderSettingsDropdown(width.controlEl, {
        label: widthLabel,
        options: [
          { value: "default", text: t("toolbar.defaultWidth"), preserveValueOnSelect: true },
          { value: "wide", text: t("toolbar.wide"), preserveValueOnSelect: true },
        ],
        value: this.plugin.settings.newViewDefaults?.shared.displayWidth ?? "default",
        focusOptions: true,
        onChange: async value => {
          if (this.savingCreationWidth || (value !== "default" && value !== "wide")) return;
          this.savingCreationWidth = true;
          control.button.disabled = true;
          try { await this.plugin.saveNewViewDisplayWidth(value); }
          catch (error) { new Notice(t("errors.updateFailed", { error: String(error) })); }
          finally {
            this.savingCreationWidth = false;
            // display() may have replaced the settings row while this save was pending.
            this.refreshCreationWidth?.(control.button);
          }
        },
      });
      control.button.disabled = this.savingCreationWidth;
      control.button.setAttribute("aria-label", `${widthLabel}: ${control.valueEl.textContent}`);
      if (restoreFocus && control.button.isConnected) control.button.focus({ preventScroll: true });
    };
    this.refreshCreationWidth = renderWidth;
    renderWidth();
    let editor: NewViewDefaultsModal | undefined;
    new Setting(group)
      .setName(t("settings.creationDefaults.item"))
      .setDesc(t("settings.creationDefaults.description"))
      .addButton(button => button.setButtonText(t("settings.creationDefaults.edit")).onClick(() => {
        if (editor?.containerEl.isConnected) return;
        editor = new NewViewDefaultsModal(this.app, this.plugin.settings.newViewDefaults, draft => this.plugin.saveNewViewDefaults(draft));
        editor.open();
      }));
  }

  private renderSettingsFolding(parent: HTMLElement): void {
    const group = this.createSettingGroup(parent, "settings.folding.title");
    const read = () => normalizeSettingsFolding(this.plugin.settings.settingsFolding);
    let saving = false;
    let customize: ButtonComponent | undefined;
    let editor: SettingsFoldingModal | undefined;
    new Setting(group).setName(t("settings.folding.enabled")).setDesc(t("settings.folding.enabledHelp"))
      .addToggle(toggle => {
        const updateToggle = (disabled: boolean) => {
          const current = read().enabled;
          toggle.setDisabled(disabled).setValue(current);
          const input = toggle.toggleEl.querySelector("input");
          if (input) { input.checked = current; input.disabled = disabled; }
          toggle.toggleEl.tabIndex = disabled ? -1 : 0;
        };
        toggle.setTooltip(t("settings.folding.enabled"));
        toggle.toggleEl.setAttribute("aria-label", t("settings.folding.enabled"));
        updateToggle(false);
        toggle.onChange(async value => {
          // Obsidian invokes onChange on programmatic setValue too, including rollback.
          if (saving || value === read().enabled) return;
          saving = true;
          toggle.setDisabled(true);
          const input = toggle.toggleEl.querySelector("input");
          if (input) input.disabled = true;
          toggle.toggleEl.tabIndex = -1;
          customize?.setDisabled(true);
          try { await this.plugin.saveSettingsFolding({ enabled: value }); }
          catch (error) { new Notice(t("errors.updateFailed", { error: String(error) })); }
          finally {
            updateToggle(false);
            customize?.setDisabled(false);
            saving = false;
          }
        });
      });
    new Setting(group).setName(t("settings.folding.items")).setDesc(t("settings.folding.itemsHelp"))
      .addButton(button => {
        customize = button;
        button.setButtonText(t("settings.folding.customizeButton")).onClick(() => {
          if (saving || editor?.containerEl.isConnected) return;
          editor = new SettingsFoldingModal(this.app, read(), draft => this.plugin.saveSettingsFolding({ items: draft.items }));
          editor.open();
        });
      });
  }

  /** 创建一个分组卡片，返回 body 容器供添加内容 */
  private renderReminderPreferences(parent: HTMLElement): void {
    const group = this.createSettingGroup(parent, "reminder.title");
    const rows = new Map<keyof RecordReminderPreferences, ToggleComponent>();
    let writing = false;
    let refreshing = false;
    let testRunning = false;
    let desktopRow: Setting | undefined;
    let desktopTest: ButtonComponent | undefined;
    let desktopStatus: HTMLSpanElement | undefined;
    const setDisabled = (toggle: ToggleComponent, disabled: boolean): void => {
      toggle.setDisabled(disabled);
      const input = toggle.toggleEl.querySelector("input");
      if (input) input.disabled = disabled;
      toggle.toggleEl.tabIndex = disabled ? -1 : 0;
    };
    const refresh = (): void => {
      refreshing = true;
      try {
        const preferences = this.plugin.getRecordReminderPreferences();
        for (const [key, toggle] of rows) {
          toggle.setValue(preferences[key]);
          const input = toggle.toggleEl.querySelector("input");
          if (input) input.checked = preferences[key];
          setDisabled(toggle, (key !== "enabled" && !preferences.enabled) ||
            (key === "desktopNotificationPreview" && !preferences.desktopSystemNotifications));
        }
        if (desktopRow && desktopTest && desktopStatus) {
          const permission = this.plugin.getDesktopReminderPermission();
          const inactive = !preferences.enabled || !preferences.desktopSystemNotifications;
          const blocked = permission === "denied" || permission === "unavailable";
          const status = inactive ? "off" : blocked ? "blocked" :
            this.plugin.hasVerifiedDesktopReminder() ? "verified" : "unchecked";
          desktopStatus.dataset.state = status;
          desktopStatus.setText(t(`settings.reminders.status.${status}`));
          const reason = blocked && !inactive ? t(`settings.reminders.permission.${permission}`) : "";
          desktopRow.setDesc(reason || t("settings.reminders.desktopNotificationsDesc"));
          desktopTest.setDisabled(testRunning || inactive || blocked);
          desktopTest.setButtonText(t(testRunning ? "settings.reminders.testWaiting" :
            blocked && !inactive ? "settings.reminders.testDisabled" : "settings.reminders.test"));
        }
      } finally {
        refreshing = false;
      }
    };
    const add = (key: keyof RecordReminderPreferences, label: string): Setting => {
      return new Setting(group).setName(t(label)).setDesc(t(`${label}Desc`)).addToggle(toggle => {
        toggle.setTooltip(t(label));
        toggle.toggleEl.setAttribute("aria-label", t(label));
        rows.set(key, toggle);
        toggle.onChange(async (value) => {
          // Obsidian also calls onChange from setValue; programmatic refreshes must not save.
          if (refreshing || writing) return;
          writing = true;
          for (const control of rows.values()) setDisabled(control, true);
          try {
            await this.plugin.setRecordReminderPreference(key, value);
          } catch (error) {
            new Notice(t("errors.updateFailed", { error: String(error) }));
          } finally {
            writing = false;
            refresh();
          }
        });
      });
    };
    add("enabled", "settings.reminders.enabled");
    if (Platform.isDesktopApp) {
      desktopRow = add("desktopSystemNotifications", "settings.reminders.desktopNotifications");
      desktopRow.settingEl.addClass("db-desktop-reminder-setting");
      desktopStatus = desktopRow.nameEl.createSpan({ cls: "db-desktop-reminder-status", attr: { role: "status" } });
      const row = desktopRow;
      const win = row.settingEl.ownerDocument.defaultView;
      const event = this.app.workspace.on("record-reminder-desktop-status-change" as never, refresh);
      win?.addEventListener("focus", refresh);
      this.stopDesktopReminderRefresh = () => {
        this.app.workspace.offref(event);
        win?.removeEventListener("focus", refresh);
      };
      row.addButton(button => {
        desktopTest = button;
        row.controlEl.prepend(button.buttonEl);
        button.setButtonText(t("settings.reminders.test")).onClick(async () => {
          if (testRunning || writing) return;
          testRunning = true;
          refresh();
          new Notice(t("settings.reminders.testSwitchApp"));
          const failed = () => { new Notice(t("settings.reminders.testFailed")); refresh(); };
          try {
            const result = await this.plugin.sendDesktopReminderTest(failed, refresh);
            if (result === "timed-out") new Notice(t("settings.reminders.testTimedOut"));
            else if (result === "unavailable" && this.plugin.getRecordReminderPreferences().desktopSystemNotifications) failed();
          } catch { failed(); }
          finally { testRunning = false; refresh(); }
        });
      });
    }
    if (Platform.isDesktopApp) add("desktopNotificationPreview", "settings.reminders.desktopNotificationPreview");
    add("showInboxRibbon", "settings.reminders.ribbon");
    add("showDatabaseToolbar", "settings.reminders.toolbar");
    refresh();
  }

  private createSettingGroup(
    parent: HTMLElement,
    titleKey: string,
    descKey?: string,
  ): HTMLElement {
    const group = parent.createDiv({ cls: "setting-group" });
    group.createDiv({ cls: "setting-group-title", text: t(titleKey) });
    if (descKey) {
      group.createDiv({ cls: "setting-group-desc", text: t(descKey) });
    }
    return group.createDiv({ cls: "setting-group-body" });
  }

  /** 关闭 Obsidian 设置面板 */
  private closeSettings(): void {
    // Obsidian 内部 API：app.setting.close() 可关闭设置面板
    const appInternal = this.app as App & { setting?: { close(): void } };
    const setting = appInternal.setting;
    if (setting) {
      setting.close();
    }
  }

  /** 渲染新建数据库按钮 */
  private renderAddDatabaseButton(parent: HTMLElement): void {
    const btn = parent.createEl("button", { cls: "db-settings-add-database" });
    setIcon(btn.createSpan({ cls: "db-settings-add-icon" }), "plus");
    btn.createSpan({ text: t("settings.addDatabaseFile") });
    btn.onclick = async () => {
      const result = await new AddDatabaseModal(
        this.app,
        this.plugin.settings.statusPresets,
        this.plugin.settings.defaultStatusPresetId,
        this.plugin.settings.databaseFolder || DEFAULT_SETTINGS.databaseFolder,
      ).openAndWait();
      if (!result) return;
      const name = this.getUniqueDatabaseName(result.name || t("defaults.newDatabase"));
      const file = await createDatabaseFromModalResult(
        this.app, this.plugin.dataSource, result, name,
        this.plugin.settings.databaseFolder || DEFAULT_SETTINGS.databaseFolder,
        (config) => this.plugin.prepareNewDatabasePropertyTypeConflicts(config),
        () => this.plugin.settings.newViewDefaults,
      );
      if (!file) return;
      new Notice(t("notice.createdDbFile", { path: file.path }));
      this.closeSettings();
      await this.plugin.openDashboardReference(file.path);
    };
  }

  private renderGlobalStatusPresetSetting(containerEl: HTMLElement): void {
    const presets = normalizeStatusPresets(this.plugin.settings.statusPresets);
    this.plugin.settings.statusPresets = presets;
    this.plugin.settings.defaultStatusPresetId = resolveDefaultStatusPresetId(presets, this.plugin.settings.defaultStatusPresetId);
    const setting = new Setting(containerEl)
      .setName(t("settings.statusPresets.name"))
      .setDesc(t("settings.statusPresets.desc"));
    setting.settingEl.addClass("db-status-preset-setting-item");
    this.renderSettingsDropdown(setting.controlEl, {
      label: t("settings.statusPresets.name"),
      options: presets.map((preset) => ({ value: preset.id, text: preset.name })),
      value: this.plugin.settings.defaultStatusPresetId || DEFAULT_STATUS_PRESET_ID,
      onChange: async (value) => {
        this.plugin.settings.defaultStatusPresetId = value;
        await this.plugin.saveSettings();
        this.display();
      },
    });
    setting
      .addButton((btn) =>
        btn.setButtonText(t("statusPresets.manage")).onClick(() => {
          new StatusPresetManagerModal(
            this.app,
            t("settings.statusPresets.name"),
            this.plugin.settings.statusPresets || getBuiltinStatusPresets(),
            this.plugin.settings.defaultStatusPresetId,
            async (nextPresets, defaultPresetId) => {
              this.plugin.settings.statusPresets = nextPresets;
              this.plugin.settings.defaultStatusPresetId = defaultPresetId;
              await this.plugin.saveSettings();
              this.display();
            }
          ).open();
        })
      );
  }

  private renderSettingsDropdown(
    parent: HTMLElement,
    options: {
      label: string;
      options: DropdownOption[];
      value: string;
      focusOptions?: boolean;
      onChange(value: string): void | Promise<void>;
    }
  ) {
    return createDropdownField({
      parent,
      label: options.label,
      options: options.options,
      value: options.value,
      className: "db-settings-dropdown",
      hideLabel: true,
      focusOptions: options.focusOptions,
      onChange: (value) => {
        void options.onChange(value);
      },
    });
  }

  private getUniqueDatabaseName(baseName: string): string {
    const legacyDatabases = (this.plugin.settings as unknown as { databases?: unknown }).databases;
    const existing = new Set([
      ...(Array.isArray(legacyDatabases) ? legacyDatabases.map((db) => (db as DatabaseConfig).name) : []),
      ...this.plugin.dataSource.getViewDefFiles().map((entry) => entry.config.name),
    ]);
    if (!existing.has(baseName)) return baseName;
    let i = 1;
    while (existing.has(`${baseName} ${i}`)) i++;
    return `${baseName} ${i}`;
  }

  /** 渲染文件型数据库卡片（含拖拽、路径、元信息、hover 操作按钮） */
  private renderFileDatabaseCard(parent: HTMLElement, files: DatabaseFileEntry[], index: number): void {
    const entry = files[index];
    const config = entry.config;

    const section = parent.createDiv({
      cls: "settings-section db-settings-database-card",
      attr: { title: entry.file.path },
    });
    this.attachFileDragEvents(section, parent, files, index);

    const heading = section.createDiv({ cls: "db-settings-database-heading" });
    this.renderFileDragHandle(heading);
    this.renderMobileReorder(heading, index, files.length, (from, to) => this.moveFileDatabase(files, from, to));

    const title = heading.createDiv({ cls: "db-settings-database-title" });
    title.createDiv({ cls: "db-settings-database-name", text: config.name || entry.file.basename });

    // 文件路径
    heading.createSpan({
      cls: "db-settings-database-path",
      text: entry.file.path,
      attr: { title: entry.file.path },
    });

    // 元信息：列数、视图数
    heading.createSpan({
      cls: "db-settings-database-meta",
      text: `${config.schema?.columns?.length ?? 0} ${t("settings.databaseList.columns")}, ${config.views?.length ?? 0} ${t("settings.databaseList.views")}`,
    });

    // 打开按钮（hover 时显示）
    const openBtn = heading.createEl("button", {
      cls: "db-settings-open-button",
      attr: { type: "button" },
    });
    setIcon(openBtn, "arrow-up-right");
    setTooltip(openBtn, t("common.open"), { delay: 100 });
    openBtn.onclick = () => {
      this.closeSettings();
      void this.plugin.openDashboardReference(entry.file.path);
    };

    // 删除按钮（hover 时显示）— 逻辑与配置型数据库一致
    const deleteButton = heading.createEl("button", {
      cls: "db-settings-delete-button",
      attr: { type: "button" },
    });
    setIcon(deleteButton, "trash");
    setTooltip(deleteButton, t("settings.deleteDatabase"), { delay: 100 });
    deleteButton.onclick = async () => {
      // 文件型数据库也能查询到关联的笔记记录
      const records = this.plugin.dataSource?.getRecordsForConfig(config) || [];
      const result = await new DeleteDatabaseModal(this.app, config.name || entry.file.basename, records.length).openAndWait();
      if (!result) return;

      // 如果勾选了同时删除关联笔记文件，将它们移至系统回收站
      if (result.deleteFiles && this.plugin.dataSource) {
        for (const record of records) {
          try {
            await this.plugin.dataSource.trashNote(record.file);
          } catch (e) {
            console.warn(`Failed to trash file ${record.file.path}:`, e);
          }
        }
      }

      // Both actions remove the live database file. Plugin trash additionally keeps a restorable snapshot.
      try {
        await this.plugin.dataSource.trashNote(entry.file);
      } catch (e) {
        new Notice(t("errors.deleteFailed", { error: String(e) }));
        return;
      }

      if (result.action === "plugin-trash") {
        // 移至插件回收站：保存配置快照
        if (!this.plugin.settings.trashedDatabases) this.plugin.settings.trashedDatabases = [];
        this.plugin.settings.trashedDatabases.push({
          database: JSON.parse(JSON.stringify(config)) as DatabaseConfig,
          deletedAt: Date.now(),
        });
      }

      // 从 databaseFileOrder 中移除
      const order = this.plugin.settings.databaseFileOrder || [];
      this.plugin.settings.databaseFileOrder = order.filter((p) => p !== entry.file.path);
      try {
        await this.plugin.saveSettings();
      } catch (e) {
        console.error("Note Database: failed to save database trash settings", e);
        new Notice(t("errors.updateFailed", { error: String(e) }));
      }
      this.display();
    };
  }

  /** 给文件型数据库卡片添加拖拽事件 */
  private attachFileDragEvents(section: HTMLElement, parent: HTMLElement, files: DatabaseFileEntry[], index: number): void {
    section.draggable = true;
    section.ondragstart = (event) => {
      if (this.shouldIgnoreFileDatabaseDrag(event)) {
        event.preventDefault();
        return;
      }
      this.draggedFileEntry = files[index];
      event.dataTransfer?.setData("text/plain", files[index].file.path);
      if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
      section.addClass("is-dragging");
    };
    section.ondragover = (event) => {
      if (this.draggedFileEntry == null || this.draggedFileEntry === files[index]) return;
      event.preventDefault();
      section.addClass("is-drop-target");
    };
    section.ondragleave = () => section.removeClass("is-drop-target");
    section.ondrop = (event) => {
      if (this.draggedFileEntry == null || this.draggedFileEntry === files[index]) return;
      event.preventDefault();
      section.removeClass("is-drop-target");
      void this.moveFileDatabase(files, files.indexOf(this.draggedFileEntry), index);
    };
    section.ondragend = () => {
      this.draggedFileEntry = null;
      section.removeClass("is-dragging");
      parent.querySelectorAll(".db-settings-database-card.is-drop-target").forEach((el) => el.removeClass("is-drop-target"));
    };
  }

  /** 渲染文件型数据库拖拽手柄 */
  private renderFileDragHandle(heading: HTMLElement): void {
    heading.createSpan({
      cls: "db-settings-database-drag",
      text: "⋮⋮",
      attr: { title: t("panel.dragToSort") },
    });
  }

  private shouldIgnoreFileDatabaseDrag(event: DragEvent): boolean {
    return isHTMLElement(event.target)
      && event.target.closest("input, select, textarea, button, .db-mobile-reorder-controls") != null;
  }

  /** 渲染移动端上/下移按钮 */
  private renderMobileReorder(heading: HTMLElement, index: number, total: number, onMove: (from: number, to: number) => Promise<void>): void {
    const controls = heading.createSpan({ cls: "db-mobile-reorder-controls" });
    const upBtn = controls.createEl("button", {
      attr: { type: "button" },
    });
    setIcon(upBtn, "arrow-up");
    setTooltip(upBtn, t("menu.moveUp"), { delay: 100 });
    upBtn.disabled = index === 0;
    upBtn.onclick = (event) => { event.preventDefault(); void onMove(index, index - 1); };
    const downBtn = controls.createEl("button", {
      attr: { type: "button" },
    });
    setIcon(downBtn, "arrow-down");
    setTooltip(downBtn, t("menu.moveDown"), { delay: 100 });
    downBtn.disabled = index >= total - 1;
    downBtn.onclick = (event) => { event.preventDefault(); void onMove(index, index + 1); };
  }

  /** 移动文件型数据库顺序 */
  private async moveFileDatabase(files: DatabaseFileEntry[], fromIndex: number, toIndex: number): Promise<void> {
    if (fromIndex < 0 || fromIndex >= files.length || toIndex < 0 || toIndex >= files.length) return;
    const fromPath = files[fromIndex].file.path;
    const toPath = files[toIndex].file.path;
    // 先确保所有文件路径都在 order 中
    const order = [...(this.plugin.settings.databaseFileOrder || [])];
    for (const f of files) {
      if (!order.includes(f.file.path)) order.push(f.file.path);
    }
    this.plugin.settings.databaseFileOrder = moveDatabaseFilePath(order, fromPath, toPath);
    this.draggedFileEntry = null;
    await this.plugin.saveSettings();
    this.display();
  }

}

/** 回收站管理弹窗 */
class TrashManagerModal extends Modal {
  constructor(
    app: App,
    private plugin: NoteDatabasePlugin,
    private onRefresh: () => void,
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("note-database-modal");
    contentEl.createEl("h3", { text: t("settings.trash.manageTitle") });
    makeModalDraggable(this);
    contentEl.createDiv({ cls: "db-delete-modal-info", text: t("settings.trash.manageDesc") });

    const trash = this.plugin.settings.trashedDatabases;
    if (!trash || trash.length === 0) {
      contentEl.createDiv({ cls: "db-panel-empty", text: t("settings.trash.empty") });
      return;
    }

    const list = contentEl.createDiv({ cls: "db-trash-manager-list" });
    for (let i = 0; i < trash.length; i++) {
      const item = trash[i];
      const row = list.createDiv({ cls: "db-trash-manager-row" });

      // 左侧信息区
      const info = row.createDiv({ cls: "db-trash-manager-info" });
      info.createDiv({ cls: "db-trash-manager-name", text: item.database.name || t("common.untitled") });

      // 描述（最多 100 字）
      if (item.database.description) {
        const desc = item.database.description.length > 100
          ? item.database.description.slice(0, 100) + "..."
          : item.database.description;
        info.createDiv({ cls: "db-trash-manager-desc", text: desc });
      }

      // 元信息行：列数、视图数、删除日期
      const meta = info.createDiv({ cls: "db-trash-manager-meta" });
      meta.createSpan({ text: `${item.database.schema?.columns?.length ?? 0} ${t("settings.databaseList.columns")}, ${item.database.views?.length ?? 0} ${t("settings.databaseList.views")}` });
      meta.createSpan({ cls: "db-trash-manager-date", text: new Date(item.deletedAt).toLocaleDateString() });

      // 右侧操作按钮
      const actions = row.createDiv({ cls: "db-trash-manager-actions" });

      // 恢复按钮
      const restoreBtn = actions.createEl("button", {
        cls: "db-settings-trash-icon-btn",
        attr: { type: "button" },
      });
      setIcon(restoreBtn, "rotate-ccw");
      setTooltip(restoreBtn, t("common.restore"), { delay: 100 });
      restoreBtn.onclick = () => {
        this.openRestoreConfirmModal(item, i, trash);
      };

      // 永久删除按钮
      const permDeleteBtn = actions.createEl("button", {
        cls: "db-settings-trash-icon-btn db-settings-trash-danger",
        attr: { type: "button" },
      });
      setIcon(permDeleteBtn, "trash-2");
      setTooltip(permDeleteBtn, t("common.permanentlyDelete"), { delay: 100 });
      permDeleteBtn.onclick = async () => {
        const confirmed = await confirmWithModal(this.app, {
          title: t("common.permanentlyDelete"),
          message: t("settings.trash.confirmPermanentDelete", { name: item.database.name || t("common.untitled") }),
          confirmText: t("common.permanentlyDelete"),
          danger: true,
        });
        if (!confirmed) return;
        trash.splice(i, 1);
        await this.plugin.saveSettings();
        this.onRefresh();
        this.onOpen();
      };
    }
  }

  /** 恢复确认弹窗：选择恢复为数据库文件 */
  private openRestoreConfirmModal(item: TrashedDatabase, index: number, trash: TrashedDatabase[]): void {
    const plugin = this.plugin;
    const rerenderTrash = () => {
      this.onRefresh();
      this.onOpen();
    };
    const restoreModal = new class extends Modal {
      onOpen(): void {
        this.contentEl.empty();
        this.contentEl.addClass("note-database-modal");
        this.contentEl.createEl("h3", { text: t("settings.trash.restoreTitle", { name: item.database.name || t("common.untitled") }) });
        makeModalDraggable(this);
        this.contentEl.createDiv({ cls: "db-delete-modal-info", text: t("settings.trash.restoreDesc") });

        const btnRow = this.contentEl.createDiv({ cls: "db-delete-modal-buttons" });
        btnRow.createEl("button", { text: t("common.cancel") }).onclick = () => this.close();

        const fileBtn = btnRow.createEl("button", {
          cls: "mod-cta",
          text: t("settings.trash.restoreAsFile"),
        });
        fileBtn.onclick = async () => {
          const existing = new Set([
            ...plugin.dataSource.getViewDefFiles().map((e) => e.config.name),
          ]);
          let name = item.database.name || t("defaults.newDatabase");
          if (existing.has(name)) {
            let j = 1;
            while (existing.has(`${name} ${j}`)) j++;
            name = `${name} ${j}`;
          }
          try {
            const database = JSON.parse(JSON.stringify(item.database)) as DatabaseConfig;
            database.name = name;
            const file = await plugin.dataSource.createViewDefFile(
              plugin.settings.databaseFolder || DEFAULT_SETTINGS.databaseFolder,
              name,
              database,
            );
            trash.splice(index, 1);
            await plugin.saveSettings();
            rerenderTrash();
            this.close();
            new Notice(t("notice.createdDbFile", { path: file.path }));
          } catch (e) {
            new Notice(t("errors.createFailed", { error: String(e) }));
          }
        };
      }
      onClose(): void { this.contentEl.empty(); }
    }(this.app);
    restoreModal.open();
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
