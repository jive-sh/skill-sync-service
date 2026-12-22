-- An MCP client reads, or submits directly. One that could submit only with an approval keeps reading, and gains nothing.
--
-- The column's CHECK still names 'approval': SQLite changes a CHECK only by rebuilding the table, and dropping the old
-- one would delete every client's workflows with it (mcp_client_workflows, ON DELETE CASCADE).
UPDATE mcp_clients SET access = 'read' WHERE access = 'approval';
