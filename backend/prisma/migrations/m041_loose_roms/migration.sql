-- AlterTable
ALTER TABLE `Device` ADD COLUMN `looseClean` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `looseWanted` JSON NULL;
