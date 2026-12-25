-- Bounds how long a query of the application role may wait or run. Without this an insert held up
-- by a lock could commit after the workflow had given up on it: the sender's retry would then be
-- answered as a duplicate and the inquiry lost. The defaults apply to sessions opened from now on.
ALTER ROLE CURRENT_USER SET lock_timeout = '5s';
ALTER ROLE CURRENT_USER SET statement_timeout = '10s';
