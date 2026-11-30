// Hand-maintained refinements of the generated Database type (./database.ts).
// postgres-meta types every SQL function argument as non-null, but non-STRICT functions
// accept NULL; override only where the app passes nulls on purpose. Keep this small.
import type { Database, Json } from './database';

type PublicSchema = Database['public'];
type Functions = PublicSchema['Functions'];

type FunctionOverrides = {
  // submit_report COALESCEs/validates every argument; optional fields are sent as null.
  submit_report: {
    Args: {
      target_user_id: number | null;
      report_content_type: string | null;
      report_content_id: string | null;
      report_reason: string | null;
      report_details: string | null;
    };
    Returns: Json;
  };
};

export type AppDatabase = Omit<Database, 'public'> & {
  public: Omit<PublicSchema, 'Functions'> & {
    Functions: Omit<Functions, keyof FunctionOverrides> & FunctionOverrides;
  };
};

export type { Json };
