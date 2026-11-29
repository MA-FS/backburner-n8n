-- Free-chat phone numbers belong to the visitor session, not to one of its workspaces.
--
-- A session that starts free chat is given a number out of the reserved pool and keeps it until the session
-- ends or is swept (deleting the row frees it). The UNIQUE constraint is what guarantees that no two sessions
-- ever hold the same number: the console's allocation takes the number in the same transaction that locks
-- the session row and switches its workspace, and a duplicate cannot be written at all. Existing sessions
-- start with no number; a chat workspace made before this migration is replaced on its next message.
ALTER TABLE visitor_sessions ADD COLUMN chat_phone text;
ALTER TABLE visitor_sessions ADD CONSTRAINT visitor_sessions_chat_phone_key UNIQUE (chat_phone);
