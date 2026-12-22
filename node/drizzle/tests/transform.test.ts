import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  findMigrationFiles,
  transformMigration,
  lintMigration,
  transformMigrationFile,
  worseExitCode,
} from "../src/cli/transform";

/**
 * Shared assertion: the JSON diagnostics contain at least one entry with
 * the given fix_result.status.
 */
function hasDiagnosticWithStatus(
  output: ReturnType<typeof transformMigration>["output"],
  status: "fixed" | "fixed_with_warning" | "unfixable",
): boolean {
  return output.files.some((f) =>
    f.diagnostics.some((d) => d.fix_result.status === status),
  );
}

describe("dsql-lint binary resolution", () => {
  test("throws when DSQL_LINT_PATH points to nonexistent file", () => {
    const originalPath = process.env["DSQL_LINT_PATH"];
    try {
      process.env["DSQL_LINT_PATH"] = "/nonexistent/dsql-lint";
      expect(() => transformMigration("SELECT 1;")).toThrow(/does not exist/);
    } finally {
      if (originalPath !== undefined) {
        process.env["DSQL_LINT_PATH"] = originalPath;
      } else {
        delete process.env["DSQL_LINT_PATH"];
      }
    }
  });
});

// Stands in for the dsql-lint binary with a script that prints `stdout`, so the
// guards on its wire format can be driven with output a real run won't produce.
function withFakeDsqlLint(stdout: string, assert: () => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-dsql-lint-"));
  const binary = path.join(dir, "dsql-lint");
  fs.writeFileSync(
    binary,
    `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(stdout)});\n`,
    { mode: 0o755 },
  );
  const originalPath = process.env["DSQL_LINT_PATH"];
  process.env["DSQL_LINT_PATH"] = binary;
  try {
    assert();
  } finally {
    if (originalPath !== undefined) {
      process.env["DSQL_LINT_PATH"] = originalPath;
    } else {
      delete process.env["DSQL_LINT_PATH"];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// A shebang script is not directly spawnable on Windows; CI is ubuntu.
const describeOnPosix = process.platform === "win32" ? describe.skip : describe;

describeOnPosix("dsql-lint JSON contract", () => {
  test("rejects output that is not JSON", () => {
    // What a native crash looks like: a panic on stdout instead of JSON.
    withFakeDsqlLint("thread 'main' panicked at 'index out of bounds'", () => {
      expect(() => transformMigration("SELECT 1;")).toThrow(
        /dsql-lint did not produce valid JSON/,
      );
    });
  });

  test("rejects an unsupported schema_version rather than misreading the shape", () => {
    withFakeDsqlLint(JSON.stringify({ schema_version: 2, files: [] }), () => {
      expect(() => transformMigration("SELECT 1;")).toThrow(
        /schema_version 2 is not supported/,
      );
    });
  });
});

describe("Migration Transformer (dsql-lint)", () => {
  test("passes through clean CREATE TABLE unchanged", () => {
    const input = `CREATE TABLE "user" (
    "id" UUID NOT NULL,
    "name" VARCHAR(100),
    PRIMARY KEY ("id")
);`;

    const result = transformMigration(input);

    expect(result.exitCode).toBe(0);
    expect(result.sql).toContain('CREATE TABLE "user"');
    expect(result.sql).toContain("PRIMARY KEY");
  });

  describe("CREATE INDEX transformation", () => {
    test("converts CREATE INDEX to CREATE INDEX ASYNC", () => {
      const input = `CREATE INDEX "user_email_idx" ON "user"("email");`;

      const result = transformMigration(input);

      // dsql-lint >= 0.2 classifies the ASYNC rewrite as fixed_with_warning
      // (exit 3): the index builds in the background and isn't ready when the
      // statement returns. The rewrite still happens.
      expect(result.exitCode).toBe(3);
      expect(result.sql).toContain("CREATE INDEX ASYNC");
      expect(result.sql).not.toMatch(/CREATE\s+INDEX\s+"/);
    });

    test("does not double-convert already ASYNC indexes", () => {
      const input = `CREATE INDEX ASYNC "user_email_idx" ON "user"("email");`;

      const result = transformMigration(input);

      expect(result.exitCode).toBe(0);
      expect(result.sql).not.toContain("ASYNC ASYNC");
      expect(result.sql).toContain("CREATE INDEX ASYNC");
    });
  });

  describe("foreign key support", () => {
    test("adds NOT VALID to ALTER TABLE ADD FOREIGN KEY statements", () => {
      const input = `ALTER TABLE "post" ADD CONSTRAINT "post_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "user"("id");`;

      const result = transformMigration(input);

      expect(result.exitCode).toBe(3);
      expect(result.sql).toContain("FOREIGN KEY");
      expect(result.sql).toContain("REFERENCES");
      expect(result.sql).toContain("NOT VALID");
      expect(hasDiagnosticWithStatus(result.output, "fixed_with_warning")).toBe(
        true,
      );
    });

    test("preserves DROP CONSTRAINT for a foreign key", () => {
      const input = `ALTER TABLE "Pet" DROP CONSTRAINT "Pet_ownerId_fkey";`;

      const result = transformMigration(input);

      expect(result.exitCode).toBe(0);
      expect(result.sql).toContain("DROP CONSTRAINT");
    });
  });

  describe("lintMigration", () => {
    test("returns exit code 0 for clean SQL", () => {
      const result = lintMigration(`CREATE TABLE "t" ("id" UUID PRIMARY KEY);`);

      expect(result.exitCode).toBe(0);
    });

    test("returns exit code 1 for SQL with issues", () => {
      const result = lintMigration(`CREATE INDEX "idx" ON "t"("col");`);

      expect(result.exitCode).toBe(1);
    });
  });
});

describe("worseExitCode", () => {
  test("unfixable (1) beats everything", () => {
    expect(worseExitCode(0, 1)).toBe(1);
    expect(worseExitCode(3, 1)).toBe(1);
    expect(worseExitCode(1, 3)).toBe(1);
  });

  test("warning (3) beats clean (0)", () => {
    expect(worseExitCode(0, 3)).toBe(3);
    expect(worseExitCode(3, 0)).toBe(3);
  });

  test("clean stays clean", () => {
    expect(worseExitCode(0, 0)).toBe(0);
  });
});

describe("findMigrationFiles", () => {
  let outDir: string;

  beforeEach(() => {
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), "drizzle-out-"));
  });

  afterEach(() => {
    fs.rmSync(outDir, { recursive: true });
  });

  function write(relPath: string): void {
    fs.mkdirSync(path.dirname(path.join(outDir, relPath)), { recursive: true });
    fs.writeFileSync(path.join(outDir, relPath), "");
  }

  test("finds flat migrations (drizzle-kit < 1.0)", () => {
    write("0001_b.sql");
    write("0000_a.sql");
    write("meta/_journal.json");

    expect(findMigrationFiles(outDir)).toEqual([
      path.join(outDir, "0000_a.sql"),
      path.join(outDir, "0001_b.sql"),
    ]);
  });

  test("finds per-folder migrations (drizzle-kit >= 1.0)", () => {
    write("20261201000002_b/migration.sql");
    write("20261201000002_b/snapshot.json");
    write("20261201000001_a/migration.sql");

    expect(findMigrationFiles(outDir)).toEqual([
      path.join(outDir, "20261201000001_a", "migration.sql"),
      path.join(outDir, "20261201000002_b", "migration.sql"),
    ]);
  });

  test("follows symlinked migrations in both layouts", () => {
    write("target/0000_a.sql");
    write("target/20261201000001_b/migration.sql");
    fs.symlinkSync(
      path.join(outDir, "target", "0000_a.sql"),
      path.join(outDir, "0000_a.sql"),
    );
    fs.symlinkSync(
      path.join(outDir, "target", "20261201000001_b"),
      path.join(outDir, "20261201000001_b"),
    );

    expect(findMigrationFiles(outDir)).toEqual([
      path.join(outDir, "0000_a.sql"),
      path.join(outDir, "20261201000001_b", "migration.sql"),
    ]);
  });
});

describe("transformMigrationFile (Drizzle statement-breakpoint)", () => {
  const BREAKPOINT = "--> statement-breakpoint";

  test("transforms each statement and preserves breakpoints", () => {
    const input = [
      `CREATE TABLE "owner" ("id" UUID PRIMARY KEY);`,
      `CREATE INDEX "pet_idx" ON "pet"("ownerId");`,
    ].join(`\n${BREAKPOINT}\n`);

    const result = transformMigrationFile(input);

    // CREATE INDEX → ASYNC is fixed_with_warning (exit 3) in dsql-lint >= 0.2.
    expect(result.exitCode).toBe(3);
    expect(result.sql).toContain('CREATE TABLE "owner"');
    expect(result.sql).toContain("CREATE INDEX ASYNC");
    expect(result.sql).toContain(BREAKPOINT);
    // Two statements → exactly one breakpoint between them.
    expect(result.sql.split(BREAKPOINT)).toHaveLength(2);
  });

  test("preserves foreign keys and breakpoints while adding NOT VALID", () => {
    const input = [
      `CREATE TABLE "pet" ("id" UUID PRIMARY KEY);`,
      `ALTER TABLE "pet" ADD CONSTRAINT "pet_fk" FOREIGN KEY ("ownerId") REFERENCES "owner"("id");`,
    ].join(`\n${BREAKPOINT}\n`);

    const result = transformMigrationFile(input);

    expect(result.exitCode).toBe(3);
    expect(result.sql).toContain('CREATE TABLE "pet"');
    expect(result.sql).toContain("FOREIGN KEY");
    expect(result.sql).toContain("NOT VALID");
    expect(result.sql).toContain(BREAKPOINT);
  });

  test("emits ALTER TABLE ASYNC ... VALIDATE CONSTRAINT after a NOT VALID foreign key", () => {
    const input = [
      `CREATE TABLE "pet" ("id" UUID PRIMARY KEY);`,
      `ALTER TABLE "pet" ADD CONSTRAINT "pet_fk" FOREIGN KEY ("ownerId") REFERENCES "owner"("id");`,
    ].join(`\n${BREAKPOINT}\n`);

    const result = transformMigrationFile(input);
    const statements = result.sql.split(BREAKPOINT).map((s) => s.trim());

    expect(result.exitCode).toBe(3);
    expect(statements).toHaveLength(3);
    expect(statements[1]).toMatch(/NOT VALID;$/);
    expect(statements[2]).toBe(
      `ALTER TABLE ASYNC "pet" VALIDATE CONSTRAINT "pet_fk";`,
    );
  });

  test("emits validation for a single NOT VALID foreign key without breakpoints", () => {
    const result = transformMigrationFile(
      `ALTER TABLE "public"."pet" ADD CONSTRAINT "pet_fk" FOREIGN KEY ("ownerId") REFERENCES "owner"("id");`,
    );

    expect(result.sql.split(BREAKPOINT).map((s) => s.trim())[1]).toBe(
      `ALTER TABLE ASYNC "public"."pet" VALIDATE CONSTRAINT "pet_fk";`,
    );
  });

  test("does not emit validation for a foreign key that is not NOT VALID", () => {
    const result = transformMigrationFile(
      `CREATE TABLE "pet" ("id" UUID PRIMARY KEY);`,
    );

    expect(result.sql).not.toContain("VALIDATE CONSTRAINT");
  });

  test("single-statement input (no breakpoints) still transforms", () => {
    const result = transformMigrationFile(`CREATE INDEX "idx" ON "t"("c");`);

    // Single CREATE INDEX → ASYNC: fixed_with_warning (exit 3), see above.
    expect(result.exitCode).toBe(3);
    expect(result.sql).toContain("CREATE INDEX ASYNC");
    expect(result.outputs).toHaveLength(1);
  });

  test("rejects a breakpoint-free file with multiple statements", () => {
    // Drizzle Kit `breakpoints: false` produces this shape; the migrator would
    // otherwise send both DDLs in one execute() and DSQL would reject it.
    const input = [
      `CREATE TABLE "a" ("id" UUID PRIMARY KEY);`,
      `CREATE TABLE "b" ("id" UUID PRIMARY KEY);`,
    ].join("\n");

    expect(() => transformMigrationFile(input)).toThrow(
      /multiple SQL statements/,
    );
  });

  test("does not reject a single statement with a semicolon inside a string", () => {
    // A lone statement whose only semicolon lives in a string literal must not
    // be mistaken for a multi-statement file.
    const result = transformMigrationFile(
      `CREATE TABLE "t" ("note" TEXT DEFAULT 'a;b');`,
    );

    expect(result.sql).toContain('CREATE TABLE "t"');
    expect(result.outputs).toHaveLength(1);
  });

  describe("foreign key validation", () => {
    const fk = (t: string, c: string) =>
      `ALTER TABLE ${t} ADD CONSTRAINT ${c} FOREIGN KEY ("ownerId") REFERENCES "owner"("id");`;
    const split = (sql: string) => sql.split(BREAKPOINT).map((x) => x.trim());
    const join = (...stmts: string[]) => stmts.join(`\n${BREAKPOINT}\n`);

    test("two foreign keys each get their own VALIDATE right after their ADD", () => {
      const statements = split(
        transformMigrationFile(join(fk('"a"', '"a_fk"'), fk('"b"', '"b_fk"')))
          .sql,
      );

      expect(statements).toHaveLength(4);
      expect(statements[0]).toContain('ADD CONSTRAINT "a_fk"');
      expect(statements[1]).toBe(
        `ALTER TABLE ASYNC "a" VALIDATE CONSTRAINT "a_fk";`,
      );
      expect(statements[2]).toContain('ADD CONSTRAINT "b_fk"');
      expect(statements[3]).toBe(
        `ALTER TABLE ASYNC "b" VALIDATE CONSTRAINT "b_fk";`,
      );
    });

    test("preserves quoted identifiers with escaped quotes", () => {
      const result = transformMigrationFile(fk('"we""ird"', '"fk""x"'));

      expect(split(result.sql)[1]).toBe(
        `ALTER TABLE ASYNC "we""ird" VALIDATE CONSTRAINT "fk""x";`,
      );
    });

    test("CREATE TABLE with an inline foreign key gets no VALIDATE", () => {
      const result = transformMigrationFile(
        `CREATE TABLE "pet" ("id" UUID PRIMARY KEY, "ownerId" UUID REFERENCES "owner"("id"));`,
      );

      expect(result.sql).not.toContain("VALIDATE CONSTRAINT");
    });

    test("is idempotent with breakpoints", () => {
      const input = join(
        `CREATE TABLE "pet" ("id" UUID PRIMARY KEY);`,
        fk('"pet"', '"pet_fk"'),
      );
      const once = transformMigrationFile(input).sql;
      const twice = transformMigrationFile(once).sql;

      expect(twice).toBe(once);
      expect(once.match(/VALIDATE CONSTRAINT/g)).toHaveLength(1);
    });

    test("is idempotent without breakpoints", () => {
      const once = transformMigrationFile(fk('"pet"', '"pet_fk"')).sql;
      const twice = transformMigrationFile(once).sql;

      expect(twice).toBe(once);
      expect(once.match(/VALIDATE CONSTRAINT/g)).toHaveLength(1);
    });

    test("is idempotent with several foreign keys in one file", () => {
      const input = join(
        `CREATE TABLE "pet" ("id" UUID PRIMARY KEY);`,
        fk('"pet"', '"pet_fk"'),
        fk('"owner"', '"owner_fk"'),
        fk('"toy"', '"toy_fk"'),
      );
      const once = transformMigrationFile(input).sql;
      const twice = transformMigrationFile(once).sql;

      expect(twice).toBe(once);
      expect(once.match(/VALIDATE CONSTRAINT/g)).toHaveLength(3);
    });

    test("is idempotent with escaped quotes in identifiers", () => {
      const once = transformMigrationFile(fk('"we""ird"', '"fk""x"')).sql;
      const twice = transformMigrationFile(once).sql;

      expect(twice).toBe(once);
      expect(once.match(/VALIDATE CONSTRAINT/g)).toHaveLength(1);
    });

    test("is idempotent with schema-qualified tables", () => {
      const once = transformMigrationFile(fk('"public"."pet"', '"pet_fk"')).sql;
      const twice = transformMigrationFile(once).sql;

      expect(once).toContain(
        `ALTER TABLE ASYNC "public"."pet" VALIDATE CONSTRAINT "pet_fk";`,
      );
      expect(twice).toBe(once);
      expect(once.match(/VALIDATE CONSTRAINT/g)).toHaveLength(1);
    });

    test("an existing VALIDATE is recognised despite spacing and unquoted names", () => {
      const input = join(
        fk('"pet"', '"pet_fk"'),
        `alter  table async pet\nvalidate constraint pet_fk`,
      );

      expect(
        transformMigrationFile(input).sql.match(/VALIDATE CONSTRAINT/gi),
      ).toHaveLength(1);
    });

    test("validateForeignKeys: false skips the VALIDATE statement", () => {
      const inputs = [
        fk('"pet"', '"pet_fk"'),
        join(
          `CREATE TABLE "pet" ("id" UUID PRIMARY KEY);`,
          fk('"pet"', '"pet_fk"'),
        ),
      ];

      for (const input of inputs) {
        const result = transformMigrationFile(input, {
          validateForeignKeys: false,
        });
        expect(result.sql).toContain("NOT VALID");
        expect(result.sql).not.toContain("VALIDATE CONSTRAINT");
      }
    });
  });
});
