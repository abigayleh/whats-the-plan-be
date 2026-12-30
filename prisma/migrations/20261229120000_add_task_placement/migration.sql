-- CreateTable
CREATE TABLE "TaskPlacement" (
    "userId" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TaskPlacement_pkey" PRIMARY KEY ("userId","taskId")
);

-- AddForeignKey
ALTER TABLE "TaskPlacement" ADD CONSTRAINT "TaskPlacement_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- RLS: per-table convention — Supabase exposes every public table via PostgREST.
ALTER TABLE "TaskPlacement" ENABLE ROW LEVEL SECURITY;
