CREATE INDEX "IndexedEvent_sender_eventId_idx" ON "IndexedEvent"("sender", "eventId" DESC);
CREATE INDEX "IndexedEvent_recipient_eventId_idx" ON "IndexedEvent"("recipient", "eventId" DESC);
