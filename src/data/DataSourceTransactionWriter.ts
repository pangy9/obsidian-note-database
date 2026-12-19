import { holdReminderReads } from "./ReminderReadBarrier";
import type { DataSource, TransactionFiles, ViewConfigMutation } from "./DataSource";
import type { DatabaseConfig } from "./types";
import type { ColumnKeyRename, TransactionWriter, FrontmatterKeySnapshot, FrontmatterWrite } from "./RenameTransaction";

/**
 * 把 RenameTransaction executor 接到真实文件 IO（DataSource）—— TransactionWriter
 * 的生产适配器（R2-CO-1）。
 *
 *   patchFrontmatter → DataSource.patchFrontmatter（笔记 frontmatter：单文件队列内
 *     read→校验涉及 key==expect→apply set/delete→写回 + optimistic overlay）
 *   patchConfig      → DataSource.patchViewDefConfig（view-def：database payload CAS +
 *     rememberViewDefConfig(raw casNext) + peer notify，post-commit hook 隔离异常）
 *
 * 两端都满足 writer 契约：resolve=已落盘、reject=未写入；同 path 经 enqueueWrite 串行。
 * 正向步骤和补偿共享文件身份，避免同路径重建后误写新文件。
 */
export class DataSourceTransactionWriter implements TransactionWriter {
  constructor(
    private readonly dataSource: DataSource,
    private readonly assertWritable?: () => void,
    private readonly renameReferences?: (rename: ColumnKeyRename) => Promise<void>,
    private readonly transaction: TransactionFiles = { files: new Map(), compensating: false },
  ) {}

  holdReads(): () => void { return holdReminderReads(this.dataSource); }

  forCompensation(): TransactionWriter {
    return new DataSourceTransactionWriter(this.dataSource, undefined, this.renameReferences,
      { files: this.transaction.files, compensating: true });
  }

  async patchColumnKeyReferences(rename: ColumnKeyRename): Promise<void> {
    this.assertWritable?.();
    await this.renameReferences?.(rename);
  }

  async patchFrontmatter(
    path: string,
    expect: Record<string, FrontmatterKeySnapshot>,
    writes: Record<string, FrontmatterWrite>
  ): Promise<void> {
    this.assertWritable?.();
    await this.dataSource.patchFrontmatter(path, expect, writes, this.assertWritable, this.transaction);
  }

  async patchConfig(
    path: string,
    casExpect: unknown,
    casNext: unknown,
    typedNext?: unknown,
    mutation?: unknown
  ): Promise<void> {
    this.assertWritable?.();
    await this.dataSource.patchViewDefConfig(
      path,
      casExpect,
      casNext,
      typedNext as DatabaseConfig | undefined,
      mutation as ViewConfigMutation | undefined,
      this.assertWritable,
      this.transaction
    );
  }
}
