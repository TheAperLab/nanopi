/** Devin Connect unary RPCs used for account-scoped model discovery. */
export const DEVIN_HOST = "server.codeium.com";

/** Chat transport. The session token is only ever sent to this host. */
export const DEVIN_CONNECT_URL = `https://${DEVIN_HOST}/exa.api_server_pb.ApiServerService/GetChatMessage`;

/** Zero-billable catalog of selectors the signed-in account can name. */
export const DEVIN_CATALOG_URL = `https://${DEVIN_HOST}/exa.api_server_pb.ApiServerService/GetCliModelConfigs`;

/** Zero-billable plan, credit-rate and quota-window snapshot. */
export const DEVIN_STATUS_URL = `https://${DEVIN_HOST}/exa.seat_management_pb.SeatManagementService/GetUserStatus`;
