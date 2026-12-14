import { DeployFunction } from "hardhat-deploy/types";
import { HardhatRuntimeEnvironment } from "hardhat/types";

const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy, execute, read } = hre.deployments;

  const chip = await deploy("Chip", { from: deployer, args: [deployer], log: true });
  const game = await deploy("Outguess", { from: deployer, args: [chip.address, deployer], log: true });

  if ((await read("Chip", "minter")) !== game.address) {
    await execute("Chip", { from: deployer, log: true }, "setMinter", game.address);
  }

  console.log(`Chip (cCHIP): ${chip.address}`);
  console.log(`Outguess:     ${game.address}`);
};
export default func;
func.id = "deploy_outguess";
func.tags = ["Outguess"];
