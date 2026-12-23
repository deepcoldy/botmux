import type { GatewayResultEgressPolicyInput } from '../protected-result-policy.js';
import { projectLegacyDataMcpValidationStatus } from './data-mcp-validation.js';

/**
 * TEMPORARY deployment compatibility, deliberately isolated from generic slots.
 * Removal condition: every managed data-mcp deployment has adopted the generic
 * declaration in its host-owned bot configuration and old protected-result
 * indices no longer require the legacy read-policy fallback.
 */
export function legacyProtectedResultPolicies(): GatewayResultEgressPolicyInput {
  return {
    'data-mcp': {
      hostStatusVisible: true,
      resourceOpaque: true,
      cardTitleOnly: true,
      tools: {
        validate_sql_for_user: {
          mode: 'projected-status',
          projectCapability: 'validation_sql_identifiers_v1',
          project: (result, args) => projectLegacyDataMcpValidationStatus(
            result, typeof args?.sql === 'string' ? args.sql : undefined,
          ),
        },
        run_query_for_user: 'delivery',
        export_query_to_excel_file: { mode: 'delivery', statusArguments: ['sql', 'datasource'] },
        deliver_query_result_for_user: { mode: 'delivery', statusArguments: ['sql', 'datasource'] },
        continue_query_result_for_user: 'delivery',
        get_query_delivery_status_for_user: { mode: 'host-status', hostStatusVisible: true },
        inspect_registered_resources_for_user: { mode: 'host-status', hostStatusVisible: false },
        data_mcp_identity_probe: 'metadata',
        data_mcp_query_plan: 'metadata',
        refresh_metadata_snapshot: 'metadata',
        search_metadata_snapshot: 'metadata',
        search_dlc_tables_for_user: 'metadata',
        audit_ck_default_role_baseline: 'metadata',
        inspect_ck_resources_by_subject: 'metadata',
        inspect_ck_subjects_by_table: 'metadata',
        run_ck_permission_metadata_for_user: 'metadata',
      },
    },
  };
}
