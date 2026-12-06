import { createOption } from "../core/option";
import type { NeteaseModule } from "../core/types";

/** 清除指定私信会话的未读状态 */
const msg_private_read: NeteaseModule = (query, request) => {
  return request(
    "/api/communication/msg/unread/count/clean",
    {
      userId: query.userId,
    },
    createOption(query),
  );
};

export default msg_private_read;
