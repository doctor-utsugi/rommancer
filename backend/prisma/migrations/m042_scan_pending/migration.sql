-- AlterTable
ALTER TABLE `RomFile` ADD COLUMN `pending` BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE INDEX `RomFile_romPathId_pending_idx` ON `RomFile`(`romPathId`, `pending`);

-- CreateIndex
CREATE INDEX `RomPart_name_idx` ON `RomPart`(`name`);
