ALTER TABLE "customer_navigation_sequences"
  DROP CONSTRAINT "customer_navigation_sequences_list_check";

ALTER TABLE "customer_navigation_sequences"
  ADD CONSTRAINT "customer_navigation_sequences_list_check"
  CHECK ("list" IN (
    'master',
    'due_6_month',
    'due_1_year',
    'free_service',
    'warranty',
    'follow_up_free_service',
    'follow_up_warranty'
  ));
