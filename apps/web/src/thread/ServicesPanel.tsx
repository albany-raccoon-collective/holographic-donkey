import type { ServiceState } from "@holographic-donkey/protocol";
import type { ServicesView } from "../api.ts";
import { formatTime } from "../ui.tsx";

const stateLabels: Record<ServiceState, string> = {
  stopped: "Stopped",
  starting: "Starting",
  ready: "Ready",
  unhealthy: "Unhealthy",
  failed: "Failed",
};

type Portal = NonNullable<ServicesView["services"][number]["portal"]>;

const portalText = ({ title, description }: Portal) =>
  `Portal: ${title}${description ? ` (${description})` : ""}`;

/**
 * The health of the services in the repo's `.amp/services.yaml` (#79). It
 * only shows health: the agent or a terminal user starts services. A husk is
 * untrusted, so every string from the report shows as text, and nothing from
 * it becomes a link. Before the first report, the panel shows nothing.
 */
export function ServicesPanel({ services }: { services: ServicesView | null }) {
  if (!services) return null;
  const { configError, services: rows } = services;
  return (
    <section className="panel services" aria-label="Services">
      <h2>Services</h2>
      {configError !== null && (
        <div className="services-config-error" role="alert">
          <p>
            The repo's <code>.amp/services.yaml</code> has an error, so no
            service changed:
          </p>
          <pre>{configError}</pre>
        </div>
      )}
      {rows.length === 0 && configError === null && (
        <p className="muted">This repo has no services.</p>
      )}
      {rows.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Service</th>
              <th>State</th>
              <th className="num">Port</th>
              <th className="num">Restarts</th>
              <th>Message</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((service) => (
              <tr key={service.name} data-service={service.name}>
                <td>
                  <span className="mono">{service.name}</span>
                  {service.portal && (
                    // A title can have 200 characters: CSS cuts it to one
                    // line, and the tooltip shows all of it.
                    <div
                      className="service-portal muted small"
                      title={portalText(service.portal)}
                    >
                      {portalText(service.portal)}
                    </div>
                  )}
                </td>
                <td>
                  <span className={`service-state service-${service.state}`}>
                    {stateLabels[service.state]}
                  </span>
                </td>
                <td className="num">{service.port ?? "None"}</td>
                <td className="num">{service.restarts}</td>
                <td className="service-message small">
                  {service.message ?? ""}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="muted small">Updated {formatTime(services.updatedAt)}</p>
    </section>
  );
}
