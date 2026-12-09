ALTER TABLE "propietarios"
ADD COLUMN "telefonos" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

UPDATE "propietarios"
SET "telefonos" = ARRAY["telefono"]
WHERE "telefono" IS NOT NULL AND btrim("telefono") <> '';