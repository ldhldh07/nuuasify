export const isDevDeployed = issue => /^dev\s+배포$/i.test(String(issue?.deploymentStatus || "").trim());
