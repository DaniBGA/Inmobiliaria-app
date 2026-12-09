ALTER TABLE "inquilinos"
ADD COLUMN "telefonos" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

UPDATE "inquilinos"
SET "telefonos" = ARRAY["telefono"]
WHERE "telefono" IS NOT NULL AND btrim("telefono") <> '';