import approval from "./templates/approval.html.txt?raw";
import extraction from "./templates/extraction.html.txt?raw";
import marketing from "./templates/marketing.html.txt?raw";
import onboarding from "./templates/onboarding.html.txt?raw";
import project from "./templates/project.html.txt?raw";
import sales from "./templates/sales.html.txt?raw";

// Keep the sample files as plain text. Only the published item's sandbox renders the HTML.
export const templates = [
  {
    id: "marketing",
    label: "Marketing campaign",
    title: "Campaign recap",
    prompt: "Check an 18% conversion rate",
    html: marketing,
  },
  {
    id: "project",
    label: "Project update",
    title: "Release readiness",
    prompt: "Review a Friday launch plan",
    html: project,
  },
  {
    id: "approval",
    label: "Purchase approval",
    title: "Subscription request",
    prompt: "Clarify a $12,000 request",
    html: approval,
  },
  {
    id: "extraction",
    label: "Data extraction",
    title: "Invoice reconciliation",
    prompt: "Verify an invoice total",
    html: extraction,
  },
  {
    id: "sales",
    label: "Sales report",
    title: "Pipeline review",
    prompt: "Question an $84,000 forecast",
    html: sales,
  },
  {
    id: "onboarding",
    label: "HR onboarding",
    title: "First week checklist",
    prompt: "Assign first-week tasks",
    html: onboarding,
  },
] as const;
