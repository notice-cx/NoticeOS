// The menu reads the monitoring state for System health's mark. A test about
// something else draws the shell as if that read has not answered yet.
export const INTEGRATION_HEALTH_KEY = ["integration-health"];
export const useIntegrationHealth = () => ({ data: undefined, isError: false, status: { items: [] } });
