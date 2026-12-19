CREATE INDEX "Stream_createdLedger_streamId_idx" ON "Stream"("createdLedger", "streamId" DESC);
CREATE INDEX "Stream_startTime_streamId_idx" ON "Stream"("startTime", "streamId" DESC);
